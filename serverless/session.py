"""Keeps one GPU for a whole call.

RunPod may switch a worker off as soon as a job is done, so a call is one long job.
It connects to the call server, where the recruiter's page sends the voice once and
then each sentence. It ends soon after the page is gone, so nothing is paid for longer.
"""
import asyncio
import json
import time

import aiohttp

ABSENT_SECONDS = 60
QUIET_SECONDS = 15 * 60
LONGEST_SECONDS = 2 * 3600
CHUNK = 256 * 1024
MAX_VOICE = 6 * 1024 * 1024
MAX_LINE = 400


async def run_call(call, learn, speak):
    """`learn(wav bytes)` and `speak(text) -> bytes` block, so they run in a thread."""
    began = heard = time.monotonic()
    absent = began
    learned = False
    made = 0
    lines = asyncio.Queue()
    dropped = set()
    reason = "closed"

    async def send(socket, kind, data=b"", **more):
        await socket.send_str(json.dumps({"type": kind, "size": len(data), **more}))
        for at in range(0, len(data), CHUNK):
            await socket.send_bytes(data[at:at + CHUNK])

    current = {"socket": None}

    async def work():
        nonlocal learned, made
        while True:
            kind, name, value = await lines.get()
            socket = current["socket"]
            try:
                if kind == "voice":
                    await asyncio.to_thread(learn, value)
                    learned = True
                    if socket:
                        await send(socket, "ready")
                elif name not in dropped:
                    data = await asyncio.to_thread(speak, value)
                    made += 1
                    if current["socket"] and name not in dropped:
                        await send(current["socket"], "sound", data, id=name)
                dropped.discard(name)
            except (ConnectionError, aiohttp.ClientError):
                pass
            except Exception as error:  # one bad sentence must not end the call
                print("could not speak:", repr(error)[:200], flush=True)
                if socket and not socket.closed:
                    await send(socket, "failed", id=name)

    worker = asyncio.create_task(work())
    try:
        async with aiohttp.ClientSession() as web:
            while True:
                now = time.monotonic()
                if now - began > LONGEST_SECONDS:
                    reason = "too long"
                    break
                if absent and now - absent > ABSENT_SECONDS:
                    reason = "nobody there"
                    break
                try:
                    async with web.ws_connect(call["url"], protocols=("call", call["token"]), origin=call["origin"], heartbeat=15, max_msg_size=0) as socket:
                        current["socket"] = socket
                        voice, size = bytearray(), 0
                        while True:
                            now = time.monotonic()
                            if now - began > LONGEST_SECONDS or now - heard > QUIET_SECONDS or (absent and now - absent > ABSENT_SECONDS):
                                await socket.close()
                                break
                            try:
                                message = await socket.receive(timeout=5)
                            except asyncio.TimeoutError:
                                continue
                            if message.type == aiohttp.WSMsgType.BINARY:
                                voice += message.data
                                if size and len(voice) >= size:
                                    await lines.put(("voice", "", bytes(voice)))
                                    voice, size = bytearray(), 0
                                continue
                            if message.type != aiohttp.WSMsgType.TEXT:
                                break
                            data = json.loads(message.data)
                            kind = data.get("type")
                            if kind in ("welcome", "peer"):
                                here = data.get("peer" if kind == "welcome" else "here")
                                absent = 0 if here else (absent or time.monotonic())
                                if here:
                                    await send(socket, "ready" if learned else "need")
                                continue
                            heard = time.monotonic()
                            if kind == "voice" and 0 < data.get("size", 0) <= MAX_VOICE:
                                voice, size = bytearray(), data["size"]
                            elif kind == "say" and data.get("text"):
                                await lines.put(("say", data["id"], data["text"][:MAX_LINE]))
                            elif kind == "drop":
                                dropped.add(data["id"])
                            elif kind == "end":
                                reason = "ended"
                                return {"ended": reason, "made": made}
                        if socket.close_code == 4001:
                            reason = "replaced"
                            break
                        if time.monotonic() - heard > QUIET_SECONDS:
                            reason = "quiet"
                            break
                except (aiohttp.ClientError, ConnectionError, OSError) as error:
                    print("call server:", repr(error)[:200], flush=True)
                current["socket"] = None
                absent = absent or time.monotonic()
                await asyncio.sleep(1)
    finally:
        worker.cancel()
    return {"ended": reason, "made": made, "seconds": round(time.monotonic() - began)}
