#!/usr/bin/env python3
"""tab-mirror relay: keeps the newest version of every tab record and passes changes between
the browser on this machine (loopback) and the relay on the other machine (tailnet)."""

import contextlib
import hmac
import json
import os
import queue
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOME = Path.home()
CONFIG = Path(os.environ.get("TAB_MIRROR_CONFIG", HOME / ".config/tab-mirror/relay.json"))
STATE = Path(os.environ.get("XDG_STATE_HOME", HOME / ".local/state")) / "tab-mirror/state.json"
PING = 15
KEEP_DELETED = 30 * 86400
MAX_BODY = 8 << 20

lock = threading.Lock()
items: dict[str, dict] = {}
subscribers: dict[queue.Queue, str] = {}
outbox: queue.Queue = queue.Queue()
dirty = threading.Event()


def valid(item) -> bool:
	if not isinstance(item, dict):
		return False
	sid, v = item.get("sid"), item.get("v")
	if not (isinstance(sid, str) and 0 < len(sid) <= 64):
		return False
	if not (isinstance(v, list) and len(v) == 2 and isinstance(v[0], int) and isinstance(v[1], str)):
		return False
	if item.get("del"):
		return True
	url = item.get("u")
	# "about:newtab" stands for an empty tab
	return (
		isinstance(url, str)
		and len(url) <= 16384
		and (url == "about:newtab" or url.startswith(("http://", "https://")))
	)


def merge(incoming, source: str) -> list[dict]:
	"""Keep each record whose version beats the stored one; tell every other subscriber."""
	accepted = []
	with lock:
		for item in incoming if isinstance(incoming, list) else []:
			if not valid(item):
				continue
			old = items.get(item["sid"])
			if old is None or tuple(item["v"]) > tuple(old["v"]):
				items[item["sid"]] = item
				accepted.append(item)
		if accepted:
			for q, client in subscribers.items():
				if client != source:
					q.put(accepted)
			dirty.set()
	return accepted


def load() -> None:
	if STATE.exists():
		cutoff = (time.time() - KEEP_DELETED) * 1000
		try:
			saved = json.loads(STATE.read_text())
		except ValueError:
			# both browsers and the other relay still hold the records: start empty instead of not at all
			STATE.replace(STATE.with_suffix(".bad"))
			print(f"unreadable state moved to {STATE.with_suffix('.bad')}", flush=True)
			return
		for item in saved if isinstance(saved, list) else []:
			# ponytail: a machine offline for longer than KEEP_DELETED brings such a tab back
			if valid(item) and not (item.get("del") and item.get("d", cutoff) < cutoff):
				items[item["sid"]] = item


def saver() -> None:
	while True:
		dirty.wait()
		time.sleep(1)
		dirty.clear()
		with lock:
			text = json.dumps(list(items.values()))
		tmp = STATE.with_suffix(".tmp")
		try:
			tmp.write_text(text)
			tmp.replace(STATE)
		except OSError as e:  # a full disk: try again, or nothing is saved until the next restart
			print(f"state not saved: {e}", flush=True)
			time.sleep(30)
			dirty.set()


class Handler(BaseHTTPRequestHandler):
	protocol_version = "HTTP/1.1"
	token = ""
	forward = False

	def log_message(self, *args) -> None:
		pass

	def route(self) -> str | None:
		parts = self.path.split("?")[0].strip("/").split("/")
		if len(parts) == 2 and hmac.compare_digest(parts[0].encode(), self.token.encode()):
			return parts[1]
		self.send_error(403)
		return None

	def client(self) -> str:
		return self.path.partition("client=")[2][:64]

	def do_GET(self) -> None:
		if self.route() != "events":
			return
		self.send_response(200)
		self.send_header("Content-Type", "text/event-stream")
		self.send_header("Cache-Control", "no-store")
		self.send_header("Connection", "close")
		self.end_headers()
		q: queue.Queue = queue.Queue()
		with lock:
			snapshot = list(items.values())
			subscribers[q] = self.client()
		try:
			self.event("state", snapshot)
			while True:
				try:
					self.event("items", q.get(timeout=PING))
				except queue.Empty:
					self.event("ping", 1)
		except OSError:
			pass
		finally:
			with lock:
				del subscribers[q]

	def event(self, name: str, data) -> None:
		self.wfile.write(f"event: {name}\ndata: {json.dumps(data)}\n\n".encode())
		self.wfile.flush()

	def do_POST(self) -> None:
		if self.route() != "push":
			return
		size = int(self.headers.get("Content-Length") or 0)
		if not 0 < size <= MAX_BODY:
			self.send_error(413)
			return
		try:
			body = json.loads(self.rfile.read(size))
			accepted = merge(body["items"], str(body["client"])[:64])
		except (ValueError, KeyError, TypeError):
			self.send_error(400)
			return
		if accepted and self.forward:
			outbox.put(accepted)
		out = json.dumps({"accepted": len(accepted)}).encode()
		self.send_response(200)
		self.send_header("Content-Type", "application/json")
		self.send_header("Content-Length", str(len(out)))
		self.end_headers()
		self.wfile.write(out)


def tailnet_ip(name: str = "") -> str:
	"""Tailnet IPv4 of this machine, or of the named one; waits until tailscale answers."""
	while True:
		try:
			cmd = ["tailscale", "ip", "-4", *([name] if name else [])]
			out = subprocess.run(cmd, check=False, capture_output=True, text=True, timeout=10).stdout.split()
			if out:
				return out[0]
		except (OSError, subprocess.SubprocessError):
			pass
		time.sleep(10)


def post(url: str, payload) -> None:
	data = json.dumps(payload).encode()
	req = urllib.request.Request(url, data, {"Content-Type": "application/json"})
	urllib.request.urlopen(req, timeout=20).close()


def peer_base(conf: dict) -> str:
	peer = conf["peer"]
	host = peer if "://" in peer else f"http://{tailnet_ip(peer)}:{conf['port']}"
	return f"{host}/{conf['token']}"


def peer_link(conf: dict, me: str) -> None:
	"""Subscribe to the other machine's relay; on every connect send it what it does not have."""
	wait = 5
	while True:
		try:
			base = peer_base(conf)
			with urllib.request.urlopen(f"{base}/events?client={me}", timeout=PING * 3) as stream:
				name = ""
				for raw in stream:
					line = raw.decode().rstrip("\n")
					if line.startswith("event: "):
						name = line[7:]
					elif line.startswith("data: ") and name in ("state", "items"):
						theirs = json.loads(line[6:])
						merge(theirs, me)
						wait = 5
						if name == "state":
							known = {i["sid"]: tuple(i["v"]) for i in theirs if valid(i)}
							with lock:
								mine = [i for i in items.values() if tuple(i["v"]) > known.get(i["sid"], (-1, ""))]
							if mine:
								post(f"{base}/push", {"client": me, "items": mine})
		except (OSError, ValueError):
			pass
		# the other machine may be off for days: do not knock every few seconds
		time.sleep(wait)
		wait = min(wait * 2, 60)


def peer_sender(conf: dict, me: str) -> None:
	"""Forward what the local browser changed; a failed send is covered by the next connect."""
	while True:
		batch = outbox.get()
		with contextlib.suppress(OSError, ValueError):
			post(f"{peer_base(conf)}/push", {"client": me, "items": batch})


def serve(host: str, port: int) -> None:
	while True:
		try:
			server = ThreadingHTTPServer((host, port), Handler)
			server.daemon_threads = True
			where = "loopback" if host == "127.0.0.1" else "the tailnet address"
			print(f"tab-mirror relay listening on {where}, port {port}", flush=True)
			server.serve_forever()
		except OSError:
			time.sleep(10)  # the tailnet address is not up yet


def main() -> None:
	conf = json.loads(CONFIG.read_text())
	Handler.token = conf["token"]
	Handler.forward = bool(conf.get("peer"))
	STATE.parent.mkdir(parents=True, exist_ok=True)
	load()
	threading.Thread(target=saver, daemon=True).start()
	me = f"relay-{os.uname().nodename}"
	hosts = ["127.0.0.1"] + ([tailnet_ip()] if conf.get("tailnet") else [])
	for host in hosts:
		threading.Thread(target=serve, args=(host, conf["port"]), daemon=True).start()
	if Handler.forward:
		threading.Thread(target=peer_link, args=(conf, me), daemon=True).start()
		threading.Thread(target=peer_sender, args=(conf, me), daemon=True).start()
	threading.Event().wait()


if __name__ == "__main__":
	main()
