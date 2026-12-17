"""Mancala server: serves the game page and connects two players over a WebSocket.

Install:  py -3 -m pip install fastapi "uvicorn[standard]"
Run:      py -3 server.py
Folder:   server.py next to a folder called "static" that holds index.html,
          Mancala_game.js, online.js and the images.

Same-Wi-Fi play uses http://<this computer's address>:8000.
"""
import asyncio
import os
import random
import socket
import string
import subprocess
import threading
import time
from pathlib import Path

import database
import uvicorn
from fastapi import FastAPI, Header, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

PORT = 8000
MOVE_SECONDS = int(os.environ.get("MANCALA_TURN_SECONDS", "30"))   # seconds for one online turn
STORE_A, STORE_B = 13, 6
START = [4, 4, 4, 4, 4, 4, 0, 4, 4, 4, 4, 4, 4, 0]

# ---------- the same rules as Mancala_game.js ----------


def legal_moves(b, player):
    start = 7 if player == 0 else 0
    return [p for p in range(start, start + 6) if b[p] > 0]


def apply_move(b, player, pit):
    nb = b[:]                                   # copy, so the old board is untouched
    my_store = STORE_A if player == 0 else STORE_B
    opp_store = STORE_B if player == 0 else STORE_A
    stones, pos = nb[pit], pit
    nb[pit] = 0
    while stones > 0:
        pos = (pos + 1) % 14
        if pos == opp_store:                    # never drop a stone in the opponent's store
            continue
        nb[pos] += 1
        stones -= 1
    extra = pos == my_store
    if not extra:
        own_pit = (7 <= pos <= 12) if player == 0 else (0 <= pos <= 5)
        if own_pit and nb[pos] == 1:            # landed on an empty pit of your own side
            nb[my_store] += nb[12 - pos] + 1
            nb[12 - pos] = 0
            nb[pos] = 0
    return nb, extra


def next_player(b, player, extra):
    nxt = player if extra else 1 - player
    if not legal_moves(b, nxt):                 # a player with no stones is skipped
        nxt = 1 - nxt
    return nxt


def is_over(b):
    return b[STORE_A] > 24 or b[STORE_B] > 24 or (b[STORE_A] == 24 and b[STORE_B] == 24)


# ---------- rooms ----------

rooms = {}   # code -> room dict: board, sockets, user ids, names


def new_code():
    while True:
        code = "".join(random.choices(string.ascii_uppercase, k=4))
        if code not in rooms:
            return code


async def send(ws, message):
    try:
        await ws.send_json(message)
    except Exception:
        pass                                    # that player has probably disconnected


def outcome(board):
    if board[STORE_A] > board[STORE_B]:
        return "A"
    if board[STORE_B] > board[STORE_A]:
        return "B"
    return "draw"


def finished(room):
    """A game is over when a store passes 24, or when a player resigned."""
    return is_over(room["board"]) or room.get("resigned") is not None


def remember_game(room):
    """Write a finished match to the history, once. Both players must be logged in."""
    if room["recorded"] or not finished(room) or None in room["user_ids"]:
        return
    resigned = room.get("resigned")                 # 0 or 1 = the seat that gave up, None = nobody
    database.record_game(
        room["user_ids"][0], room["user_ids"][1],
        room["board"][STORE_A], room["board"][STORE_B],
        winner=None if resigned is None else ("B" if resigned == 0 else "A"),
        resigned=resigned is not None,
    )
    room["recorded"] = True


async def broadcast_rematch(room):
    """Tell both players who has agreed to play again. The board stays as it is."""
    message = {"type": "rematch", "wants": list(room.get("rematch") or [False, False])}
    for ws in room["players"]:
        if ws is not None:
            await send(ws, message)


async def broadcast_bar(room):
    """Tell both players who wants the score bar. It is shown only when both do."""
    message = {"type": "bar", "wants": list(room.get("bar") or [False, False])}
    for ws in room["players"]:
        if ws is not None:
            await send(ws, message)


def stop_clock(room):
    """Cancel the countdown. A finished game, or a room somebody left, has no clock."""
    room["clock_gen"] = room.get("clock_gen", 0) + 1
    room["deadline"] = None
    room["seen"] = [False, False]
    for key in ("clock", "grace"):
        task = room.get(key)
        room[key] = None
        if task is not None and not task.done():
            task.cancel()


def arm_clock(room):
    """Give the player whose turn it is MOVE_SECONDS. Replaces any clock already running."""
    stop_clock(room)
    if finished(room) or None in room["players"]:
        return
    gen = room["clock_gen"]
    room["deadline"] = time.time() + MOVE_SECONDS
    room["clock"] = asyncio.create_task(_turn_clock(room, gen))


def hold_clock(room):
    """A move is being shown. The 30s starts after both players have watched the stones land."""
    stop_clock(room)
    if finished(room) or None in room["players"]:
        return
    gen = room["clock_gen"]
    room["seen"] = [False, False]
    room["grace"] = asyncio.create_task(_clock_grace(room, gen))


async def _clock_grace(room, gen):
    """If a screen never says the animation finished, start the turn anyway."""
    try:
        await asyncio.sleep(12)
    except asyncio.CancelledError:
        return
    if room.get("clock_gen") != gen or rooms.get(room.get("code")) is not room:
        return
    if finished(room) or None in room["players"] or room.get("deadline") is not None:
        return
    room["grace"] = None
    room["deadline"] = time.time() + MOVE_SECONDS
    room["clock"] = asyncio.create_task(_turn_clock(room, gen))
    await broadcast_clock(room)


async def broadcast_clock(room):
    """The turn has really started, so both screens show the same seconds left."""
    left = None
    if room.get("deadline") and not finished(room):
        left = max(0, int(round(room["deadline"] - time.time())))
    message = {"type": "clock", "left": left}
    for ws in room["players"]:
        if ws is not None:
            await send(ws, message)


async def _turn_clock(room, gen):
    """When the time runs out, play a random legal pit for the player who stalled."""
    try:
        await asyncio.sleep(MOVE_SECONDS)
    except asyncio.CancelledError:
        return
    if room.get("clock_gen") != gen or rooms.get(room.get("code")) is not room:
        return
    if finished(room) or None in room["players"]:
        return
    player = room["current"]
    pits = legal_moves(room["board"], player)
    if not pits or room.get("clock_gen") != gen:
        return
    pit = random.choice(pits)
    room["board"], extra = apply_move(room["board"], player, pit)
    room["last"] = {"player": player, "pit": int(pit), "timeout": True}
    room["current"] = next_player(room["board"], player, extra)
    room["clock"] = None                       # this wait is over; the new clock must not cancel the send
    await broadcast_state(room)


async def broadcast_state(room):
    remember_game(room)
    over = finished(room)
    if over or None in room["players"]:
        stop_clock(room)
    elif room.get("last") is None:
        arm_clock(room)                         # opening position: nothing to watch first
    else:
        hold_clock(room)                        # the 30s waits until the stones have landed
    board = room["board"]
    left = None
    if room.get("deadline") and not over:
        left = max(0, int(round(room["deadline"] - time.time())))
    message = {
        "type": "state",
        "board": board,
        "current": room["current"],
        "names": room["names"],
        "over": over,
        "last": room.get("last"),
        "resigned": room.get("resigned"),
        "left": left,                           # seconds left for the player about to move; null when the game is over
        "bar": list(room.get("bar") or [False, False]),
        "result": (outcome(board) if room.get("resigned") is None else ("B" if room["resigned"] == 0 else "A")) if over else None,
    }
    for ws in room["players"]:
        if ws is not None:
            await send(ws, message)


# ---------- the web app ----------

app = FastAPI()
# So double-clicking static/index.html can still talk to this server.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.websocket("/ws")
async def game_socket(ws: WebSocket):
    await ws.accept()
    room, me = None, None                       # which room this connection is in, and as A (0) or B (1)
    try:
        while True:
            msg = await ws.receive_json()
            kind = msg.get("type")

            if kind == "join" and room is None:
                user = database.user_for_token(msg.get("token"))
                if user is None:
                    await send(ws, {"type": "error", "message": "Log in first"})
                    continue
                code = str(msg.get("room") or "").strip().upper()
                if code == "":                  # empty code = create a new room, you are A
                    code = new_code()
                    room = {
                        "code": code, "board": START[:], "current": 0,
                        "players": [ws, None], "user_ids": [user["id"], None],
                        "names": [user["username"], None], "recorded": False, "last": None, "resigned": None,
                        "rematch": [False, False], "bar": [False, False],
                    }
                    rooms[code] = room
                    me = 0
                else:                           # otherwise join an existing room as B
                    found = rooms.get(code)
                    if found is None or found["players"][1] is not None:
                        await send(ws, {"type": "error", "message": "Room not found or already full"})
                        continue
                    if found["user_ids"][0] == user["id"]:
                        await send(ws, {"type": "error", "message": "That account is already in this room"})
                        continue
                    found["players"][1] = ws
                    found["user_ids"][1] = user["id"]
                    found["names"][1] = user["username"]
                    room, me = found, 1
                await send(ws, {"type": "joined", "room": room["code"], "you": me, "name": user["username"]})
                if room["players"][1] is not None:      # both players are here: start
                    await broadcast_state(room)

            elif kind == "move" and room is not None and None not in room["players"]:
                board, pit = room["board"], msg.get("pit")
                if finished(room) or me != room["current"] or pit not in legal_moves(board, me):
                    await send(ws, {"type": "error", "message": "Illegal move"})
                    continue
                room["board"], extra = apply_move(board, me, pit)
                room["last"] = {"player": me, "pit": int(pit)}
                room["current"] = next_player(room["board"], me, extra)
                await broadcast_state(room)

            elif kind == "restart" and room is not None and None not in room["players"]:
                if finished(room):                  # a new game starts only when both players have agreed
                    wants = room.setdefault("rematch", [False, False])
                    wants[me] = True
                    if not all(wants):
                        await broadcast_rematch(room)
                        continue
                    remember_game(room)
                    room["board"], room["current"] = START[:], 0
                    room["recorded"] = False
                    room["last"] = None
                    room["resigned"] = None
                    room["rematch"] = [False, False]
                    await broadcast_state(room)

            elif kind == "bar" and room is not None and None not in room["players"]:
                wants = room.setdefault("bar", [False, False])
                wants[me] = bool(msg.get("want"))
                await broadcast_bar(room)
            elif kind == "seen" and room is not None and None not in room["players"]:
                # Both screens have finished showing the move, so the 30s can start.
                if finished(room) or room.get("deadline") is not None or room.get("last") is None:
                    continue
                seen = room.setdefault("seen", [False, False])
                seen[me] = True
                if all(seen):
                    arm_clock(room)
                    await broadcast_clock(room)
            elif kind == "resign" and room is not None and None not in room["players"]:
                if not finished(room) and room.get("last") is not None:   # no move yet: nothing to win
                    room["resigned"] = me
                    await broadcast_state(room)
    except WebSocketDisconnect:
        pass
    finally:                                    # this player left: tell the other one, close the room
        if room is not None and me is not None:
            other = room["players"][1 - me]
            room["players"][me] = None          # so the one who stays cannot restart a game against nobody
            if other is not None and None not in room["user_ids"]:
                unplayed = room.get("last") is None and not finished(room)
                if not finished(room) and not unplayed:   # leaving before any move is not a loss
                    room["resigned"] = me
                remember_game(room)
                await send(other, {"type": "left", "unplayed": unplayed})
            stop_clock(room)
            rooms.pop(room["code"], None)


def bearer_user(authorization: str = Header(default="")):
    token = authorization[7:].strip() if authorization.lower().startswith("bearer ") else ""
    return database.user_for_token(token)


def account_payload(user, token=None):
    body = {"username": user["username"], "is_owner": bool(user.get("is_owner"))}
    body.update(database.summary(user["id"]))
    if user.get("is_owner"):
        body["waiting_count"] = database.pending_count()      # new accounts waiting for a yes
    if token:
        body["token"] = token
    return body


@app.post("/api/register")
def api_register(body: dict):
    try:
        token, user = database.register(body.get("username"), body.get("password"))
    except database.AuthError as error:
        return JSONResponse({"message": str(error)}, status_code=400)
    if token is None:                       # created, but the owner has to approve it first
        return {"pending": True, "username": user["username"],
                "message": "Your account was created. The owner has to approve it before you can log in."}
    return account_payload(user, token)


@app.post("/api/login")
def api_login(body: dict):
    try:
        token, user = database.login(body.get("username"), body.get("password"))
    except database.AuthError as error:
        return JSONResponse({"message": str(error)}, status_code=400)
    return account_payload(user, token)


@app.post("/api/logout")
def api_logout(authorization: str = Header(default="")):
    token = authorization[7:].strip() if authorization.lower().startswith("bearer ") else ""
    database.logout(token)
    return {"ok": True}


@app.get("/api/me")
def api_me(authorization: str = Header(default="")):
    user = bearer_user(authorization)
    if user is None:
        return JSONResponse({"message": "Log in first"}, status_code=401)
    return account_payload(user)


# ---------- games against the computer ----------
# The computer plays in the browser, so the browser reports the game when it ends. The server
# does not take the browser's word for the score: it replays the moves with the real rules,
# and only saves a game that followed them and really finished.

last_computer_game = {}     # user id -> moves of the game saved last, so one game is not saved twice
_computer_saves = threading.Lock()


@app.post("/api/computer-game")
def api_computer_game(body: dict, authorization: str = Header(default="")):
    user = bearer_user(authorization)
    # A page that is closing can only send a beacon, and a beacon cannot carry the login header,
    # so the token is also accepted inside the message. A real request's header always wins.
    if user is None and body.get("token"):
        user = database.user_for_token(str(body.get("token")))
    if user is None:
        return JSONResponse({"message": "Log in first"}, status_code=401)
    level = body.get("level")
    moves = body.get("moves")
    if (level not in database.COMPUTER_LEVELS or not isinstance(moves, list) or len(moves) > 300
            or not all(type(pit) is int for pit in moves)):
        return JSONResponse({"message": "That is not a game"}, status_code=400)

    board, player = START[:], 0                 # the person is A and starts; the computer is B
    for pit in moves:
        if is_over(board) or pit not in legal_moves(board, player):
            return JSONResponse({"message": "That game did not follow the rules"}, status_code=400)
        board, extra = apply_move(board, player, pit)
        player = next_player(board, player, extra)
    resigned = body.get("resigned") is True and not is_over(board)
    if not is_over(board) and not resigned:
        return JSONResponse({"message": "That game is not finished"}, status_code=400)

    # The same game can be reported twice (the page and a tab closing). A new game sends a new
    # id, so resigning from the same position in a later game still counts.
    marker = body.get("game")
    if not isinstance(marker, int) or isinstance(marker, bool):
        marker = tuple(moves)
    with _computer_saves:
        if last_computer_game.get(user["id"]) == marker:
            return {"saved": False}
        last_computer_game[user["id"]] = marker     # claim it before writing, so a refresh cannot save it twice
    try:
        result = database.record_computer_game(user["id"], level, board[STORE_A], board[STORE_B], resigned=resigned)
    except Exception:
        with _computer_saves:
            if last_computer_game.get(user["id"]) == marker:
                last_computer_game.pop(user["id"], None)
        raise
    return {"saved": True, "result": result}


# ---------- owner only ----------

def owner_or_error(authorization):
    """Returns (owner, None) for the owner, or (None, an error response) for anybody else."""
    user = bearer_user(authorization)
    if user is None:
        return None, JSONResponse({"message": "Log in first"}, status_code=401)
    if not user.get("is_owner"):
        return None, JSONResponse({"message": "Owner only"}, status_code=403)
    return user, None


async def kick_user(user_id, text):
    """Remove a player from any live game. Closing their connection runs the same
    clean-up as leaving: the other player is told, and the room is deleted."""
    for room in list(rooms.values()):
        for seat in (0, 1):
            socket_ = room["players"][seat]
            if socket_ is not None and room["user_ids"][seat] == user_id:
                await send(socket_, {"type": "kicked", "message": text})
                try:
                    await socket_.close()
                except Exception:
                    pass


@app.get("/api/admin/users")
def api_admin_users(authorization: str = Header(default="")):
    owner, error = owner_or_error(authorization)
    if error:
        return error
    return {"users": database.list_users()}


@app.get("/api/admin/users/{user_id}/games")
def api_admin_user_games(user_id: int, authorization: str = Header(default="")):
    owner, error = owner_or_error(authorization)
    if error:
        return error
    target = database.get_user(user_id)
    if target is None:
        return JSONResponse({"message": "No such user"}, status_code=404)
    body = database.summary(user_id)
    body["username"] = target["username"]
    return body


@app.get("/api/admin/games")
def api_admin_games(authorization: str = Header(default="")):
    owner, error = owner_or_error(authorization)
    if error:
        return error
    return {"games": database.recent_games()}


@app.post("/api/admin/users/{user_id}/approve")
def api_admin_approve(user_id: int, authorization: str = Header(default="")):
    owner, error = owner_or_error(authorization)
    if error:
        return error
    if database.get_user(user_id) is None:
        return JSONResponse({"message": "No such user"}, status_code=404)
    database.set_approved(user_id)
    return {"ok": True}


@app.post("/api/admin/users/{user_id}/block")
async def api_admin_block(user_id: int, body: dict, authorization: str = Header(default="")):
    owner, error = owner_or_error(authorization)
    if error:
        return error
    target = database.get_user(user_id)
    if target is None:
        return JSONResponse({"message": "No such user"}, status_code=404)
    if target["is_owner"]:
        return JSONResponse({"message": "The owner account cannot be blocked"}, status_code=400)
    blocked = bool(body.get("blocked"))
    database.set_blocked(user_id, blocked)
    if blocked:
        await kick_user(user_id, "The owner blocked this account.")
    return {"ok": True}


@app.post("/api/admin/users/{user_id}/password")
def api_admin_password(user_id: int, body: dict, authorization: str = Header(default="")):
    owner, error = owner_or_error(authorization)
    if error:
        return error
    target = database.get_user(user_id)
    if target is None:
        return JSONResponse({"message": "No such user"}, status_code=404)
    if target["is_owner"]:
        return JSONResponse({"message": "The owner password is set on the server, not here"}, status_code=400)
    try:
        database.set_password(user_id, body.get("password"))
    except database.AuthError as error:
        return JSONResponse({"message": str(error)}, status_code=400)
    return {"ok": True}


@app.delete("/api/admin/users/{user_id}")
async def api_admin_delete(user_id: int, authorization: str = Header(default="")):
    owner, error = owner_or_error(authorization)
    if error:
        return error
    target = database.get_user(user_id)
    if target is None:
        return JSONResponse({"message": "No such user"}, status_code=404)
    if target["is_owner"]:
        return JSONResponse({"message": "The owner account cannot be deleted"}, status_code=400)
    await kick_user(user_id, "The owner removed this account.")
    database.delete_user(user_id)
    return {"ok": True}


def public_host_url():
    """The address both players should open when this server is hosted online."""
    if os.environ.get("RENDER_EXTERNAL_URL"):
        return os.environ["RENDER_EXTERNAL_URL"].rstrip("/")
    if os.environ.get("FLY_APP_NAME"):
        return "https://%s.fly.dev" % os.environ["FLY_APP_NAME"]
    return None


@app.get("/api/info")
def api_info():
    """The page reads this to show this computer's address. On a hosted server (Render)
    the page is already that address, so there is nothing to show."""
    if public_host_url():
        return JSONResponse({"ip": None}, headers={"Cache-Control": "no-store"})
    ips = [ip for ip in lan_ips() if not ip.startswith("127.")]
    return JSONResponse(
        {"ip": ips[0] if ips else None, "port": PORT},
        headers={"Cache-Control": "no-store"},
    )


# Must come AFTER the /ws and /api/info routes, because it matches every other path.
class FreshStaticFiles(StaticFiles):
    """Same as StaticFiles, but tells the browser to re-check the files on every visit.

    Without this a browser may keep showing an old copy of the page after an update. "no-cache" does
    not mean "never store": the browser still asks the server, and gets a tiny 'not modified'
    answer when the file is unchanged."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/", FreshStaticFiles(directory=Path(__file__).parent / "static", html=True), name="static")


def lan_ips():
    """IPv4 addresses other computers on this network could try. Skips
    169.254 link-local adapters, which look like real addresses but are not."""
    found = []

    def add(ip):
        if ip and not ip.startswith("169.254.") and ip not in found:
            found.append(ip)

    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))        # no data is sent; this just picks the wifi address
        add(s.getsockname()[0])
    except Exception:
        pass
    finally:
        s.close()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            add(info[4][0])
    except Exception:
        pass
    return found or ["127.0.0.1"]


def allow_windows_firewall():
    """Let other computers reach port 8000. Does nothing if the rule is already
    there, and does nothing if Windows refuses (no administrator)."""
    if os.name != "nt":
        return
    probe = subprocess.run(
        ["netsh", "advfirewall", "firewall", "show", "rule", "name=Mancala"],
        capture_output=True, text=True,
    )
    if probe.returncode == 0 and "8000" in (probe.stdout or ""):
        return
    subprocess.run(
        ["netsh", "advfirewall", "firewall", "add", "rule",
         "name=Mancala", "dir=in", "action=allow", "protocol=TCP",
         "localport=%d" % PORT, "profile=any"],
        capture_output=True, text=True,
    )


if __name__ == "__main__":
    database.connect()
    database.ensure_owner()
    hosted = public_host_url()
    if hosted:
        print("Players open:  %s" % hosted, flush=True)
    else:
        allow_windows_firewall()
        ip = lan_ips()[0]
        print("On this computer:        http://127.0.0.1:%d" % PORT, flush=True)
        print("On this Wi-Fi, open:     %s:%d" % (ip, PORT), flush=True)
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", PORT)))
