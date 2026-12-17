// ===== Mancala: one 14-slot board, both players sow in the same direction (+1) =====
//   slots 0..5  = bottom row pits, left -> right   (Player B)
//   slot  6     = Player B's store (right)
//   slots 7..12 = top row pits, right -> left       (Player A)
//   slot  13    = Player A's store (left)
// The pit opposite slot p is slot 12 - p.
// Player 0 = A (top row), Player 1 = B (bottom row). A starts.

var STORE_A = 13;
var STORE_B = 6;
var EVAL_DEPTH = 12;      // search depth for the evaluation bar
// The computer's difficulty. depth = how many moves ahead it looks (see minimax below);
// mistakes = how often it ignores its search and plays a random pit instead.
var LEVELS = [
    { key: "easy",   name: "Easy",   depth: 4,  mistakes: 0.3 },
    { key: "medium", name: "Medium", depth: 6,  mistakes: 0 },
    { key: "hard",   name: "Hard",   depth: 12, mistakes: 0 }
];
var levelIndex = 2;       // which level is chosen (starts on Hard)
var vsComputer = false;  // changed by the "Opponent" button; true = computer plays Player B
var moveLog = [];        // every pit played in the current game, in order (sent to the server to save a game)
var sawOnlineMove = false; // true once an online game has had a real move (the server owns that list)
var countable = false;   // true only if this whole game is against the computer, so it can be saved
var savedGame = false;   // true once this game has been sent to the server
var computerGaveUp = false;          // true when this computer game ended by resigning, not by the stores
var computerSaveConfirmed = false;   // true once the server has accepted the result, so a refresh cannot drop it
var gameStamp = 0;       // a new number every game, so two games with the same moves both count
var online = false;   // true while playing through the server
var myPlayer = 0;     // 0 = A, 1 = B
var board = [];
var current = 0;         // whose turn: 0 = A, 1 = B
var gameOver = false;
var evaluation = 0;
var showBar = false;             // local and computer games: this player's own switch
var barWants = [false, false];   // online: the bar is shown only when both are true
var animating = false;   // true while the stones of a move are being moved on screen
var animGen = 0;         // changes when an animation is cancelled, so an old one stops by itself
var pendingAfter = [];   // work waiting for the animation to end (online: the next board from the server)
var lastMove = null;     // the move that was just played: { from, end, text }, shown under the board
var onlineNames = null;  // the two players' names, filled in by online.js

// Whose turn. The buttons live just above the board, which the page rebuilds after every move,
// so they are kept here and copied back in each time.
function turnButton(id, text, cls) {
    var el = document.getElementById(id);
    if (el) return el;
    el = document.createElement("button");
    el.id = id;
    el.className = cls;
    el.textContent = text;
    return el;
}
var torA = turnButton("100", "Player A's turn", "tor");
var torB = turnButton("101", "Player B's turn", "notTurn");
var winA = document.getElementById("ab");
var winB = document.getElementById("ac");
var draw = document.getElementById("ad");

// ---------- game rules (pure functions, used by the UI and by minimax) ----------

function legalMoves(b, player) {//checks every possiable legal move
    var start = player === 0 ? 7 : 0;//which player is it? where is the first legal move, the first col or the 7th?
    var list = [];//remeberes all the legal moves
    for (var p = start; p < start + 6; p++) {//starts checking for 6 pits, the pits on the player's side
        if (b[p] > 0) list.push(p);//if there are stones in the pit, it's a legal move
    }
    return list;//return all the legal moves
}

// Plays one move on a COPY of the board. Returns { board, extra }.
function applyMove(b, player, pit) {//gets an array (b-the board), which player is playing, and what pit he chose
    var nb = b.slice();//copies the original array
    var myStore = player === 0 ? STORE_A : STORE_B;//remebers my store
    var oppStore = player === 0 ? STORE_B : STORE_A;//opponent's store
    var stones = nb[pit];//how many stones are in the pit?
    var pos = pit;//remebers the pit
    nb[pit] = 0;//set the stones on the clicked pit to 0
    while (stones > 0) {//begins the turn
        pos = (pos + 1) % 14;//advances to the next pit
        if (pos === oppStore) continue;   // never drop a stone in the opponent's store
        nb[pos]++;//adds a stone to the pit 
        stones--;//takes one stone out of the total, (from your hand)
    }
    var extra = false;//will there be an extra turn?
    if (pos === myStore) {//if the last stone landed on the store- an extra move
        extra = true;                      // last stone in own store -> extra turn
    } else {
        var ownPit = player === 0 ? (pos >= 7 && pos <= 12) : (pos >= 0 && pos <= 5);//checks whose the turn then checks if it landed on a pit on the player's side of the board
        if (ownPit && nb[pos] === 1) {     // did it land on an empty pit of your own side
            nb[myStore] += nb[12 - pos] + 1;//adds all the stones on the opposing side plus the stone that landed on the empty pit
            nb[12 - pos] = 0;//sets both the opposit pit and the pit you landed on to 0
            nb[pos] = 0;
        }
    }
    return { board: nb, extra: extra };//returns two values, their labels "board"- for the UPD board and "extra"- wather or not there is an extra move
}

// Who moves next. A player with no stones is skipped.
function nextPlayer(b, player, extra) {//checks who is the next player to make a move
    var next = extra ? player : 1 - player;//checks if there is an extra move, if there is, then the player stays the same player, if not, it's the 2nd player's turn
    //1- player will always be the next player, if it's player A so it will become 1-0=1, if it's player B it will turn into 1-1=0
    if (legalMoves(b, next).length === 0) next = 1 - next;//if there are no legal moves for the player to make, the turn goes to the 2nd player
    return next;//return whose turn it is now
}

// ---------- evaluation + minimax ----------

// Positive = good for A, negative = good for B.
//the process: start with the current turn and plays the first move and first response and so and so until it reaches the depth
//returns a value for the position and then compares it to the next response, for the computer's turn searches for the highest value, for the opponent's the lowest value
//alpha beta- remebers the best value for the computer we found so far, and if in another move, the opponnent has a response thats lower then that, it stops the search for this move, since it's worse for sure
//same for the beta, if the next move for the computer is worse for the opponnet, it stops searching the move.
function evaluate(b) {
    return b[STORE_A] - b[STORE_B];//the evaluation, who has more stones? (since it will check the board for several moves into the future)
}

// A maximizes, B minimizes. An extra turn simply keeps the same player to move.
function minimax(b, player, depth, alpha, beta) {//gets the board, whose turn, min, max
    //if the game is won
    if (b[STORE_A] > 24) return 1000 + depth;    // A won (sooner = better)
    if (b[STORE_B] > 24) return -1000 - depth;   // B won
    var moves = legalMoves(b, player);//an array with all the possiable moves
    if (depth === 0 || moves.length === 0) return evaluate(b);//if we reached the max depth, 
    //(or it's a draw, both players have no move to makke and it's not a win or lose an so it won't return infinite or -inf) the evaluation is as it is

    var best = player === 0 ? -Infinity : Infinity;//checks for the player, if it's the computers turn, assings the max of - inf, if it's the opp's turn, assigns inf
    for (var k = 0; k < moves.length; k++) {//goes through all the possiable moves
        var r = applyMove(b, player, moves[k]);//used the apply move function to evaluate a possiable board(copy of thr board after the move is played)
        var v = minimax(r.board, nextPlayer(r.board, player, r.extra), depth - 1, alpha, beta);//r consists several variables, a board, and is there an extra move
        //v checks the minmax again, for the board after the move was applied, whose turn is that (either an extra move happend or there are no possiable moves for the next player)/\
        //aplha beta for the alpha beta pruning (גיזום) 
        if (player === 0) {//if it's the computer's turn
            if (v > best) best = v;//if the final evaluation is better than the last "best"- rewrite the best
            if (best > alpha) alpha = best;//remebers the best so far,if the current best is better than the last best, rewrite the alpha
        } else {
            if (v < best) best = v;//if it's the opponents turn, if the final evaluation is better for the opponnent than the current best evaluation, rewrite the best
            //(we assume he will pick the best possiable move, so it will go back and forth until it finds the move that favors the opponnet the most)
            //stores B's best move's value
            if (best < beta) beta = best;//if the opponnent found a better move for him than we found on the rest of the search- changge the limit for the alpha beta to be the new worse move
        }
        if (beta <= alpha) break;               //if we found a response that is worse than the best value we have so far(for both ways) stops the search for this move, since we know for sure it's worse for me
    }
    return best;//returns the value we found
}

function bestMove(b, player, depth) {//finds the best move
    var moves = legalMoves(b, player);//lists all the possiable moves
    var bestPit = moves[0];//the best move
    var bestVal = player === 0 ? -Infinity : Infinity;//its value
    for (var k = 0; k < moves.length; k++) {//searches all the moves
        var r = applyMove(b, player, moves[k]);//applies a move
        var v = minimax(r.board, nextPlayer(r.board, player, r.extra), depth - 1, -Infinity, Infinity);//checks all the responses and assignes the value based on the minmax
        if (player === 0 ? v > bestVal : v < bestVal) {//if it's players A's turn(the opponnent) find the move with the highest value, else, the lowest value
            bestVal = v;//the lowest/highest value is the new value
            bestPit = moves[k];//updates the best move
        }
    }
    return bestPit;//returns the best move
}

// The computer (Player B) picks its move according to the chosen difficulty.
function computerMove(b) {
    var level = LEVELS[levelIndex];
    var moves = legalMoves(b, 1);
    if (level.mistakes > 0 && moves.length > 1 && Math.random() < level.mistakes) {
        return moves[Math.floor(Math.random() * moves.length)];   // a deliberate slip
    }
    return bestMove(b, 1, level.depth);
}

// ---------- UI ----------

function showBoard() {
    if (online) {
        // The other player already left, so another game cannot start. Go back instead.
        if (typeof opponentLeft !== "undefined" && opponentLeft) { leaveRoom(); return; }
        sendOnline({ type: "restart" });
        return;
    }   
    cancelAnimation();
    board = [4, 4, 4, 4, 4, 4, 0, 4, 4, 4, 4, 4, 4, 0];
    current = 0;
    gameOver = false;
    moveLog = [];
    gameStamp = Date.now();
    countable = vsComputer;     // a game is only saved if it is played against the computer from the first move
    savedGame = false;
    computerGaveUp = false;
    computerSaveConfirmed = false;
    draw.className = "Win";
    winA.className = "Win";
    winB.className = "Win";
    torA.style.display = "block";
    torB.style.display = "block";
    refresh();
}

// Where the stones sit inside a pit (percent of the pit). Up to 6 stones are drawn; the number shows the real count.
var STONE_POS = [
    [],
    [[50, 50]],
    [[36, 50], [64, 50]],
    [[50, 33], [34, 64], [66, 64]],
    [[34, 34], [66, 34], [34, 66], [66, 66]],
    [[34, 32], [66, 32], [50, 50], [34, 68], [66, 68]],
    [[34, 30], [66, 30], [28, 50], [72, 50], [34, 70], [66, 70]]
];

function pitStones(n) {
    var shown = Math.min(n, 6), pos = STONE_POS[shown], html = "";
    for (var k = 0; k < shown; k++) {
        html += "<i class='stone s" + k + "' style='left:" + pos[k][0] + "%;top:" + pos[k][1] + "%'></i>";
    }
    return html;
}

// A store is a tall pill: stones pile up from the bottom, 3 per row, up to 18 drawn.
function storeStones(n) {
    var shown = Math.min(n, 18), html = "";
    for (var k = 0; k < shown; k++) {
        var x = 26 + (k % 3) * 24 + ((k * 7) % 5 - 2);
        var y = 90 - Math.floor(k / 3) * 13 + ((k * 5) % 4 - 2);
        html += "<i class='stone s" + (k % 6) + "' style='left:" + x + "%;top:" + y + "%'></i>";
    }
    return html;
}

function pitHtml(id, n, playable, mark) {
    return "<div class='pit" + (mark ? " " + mark : "") + (playable ? " playable' role='button' tabindex='0" +
        "' onkeydown=\"if(event.key==='Enter'||event.key===' ')MoveStones(this)\"" : "'") +
        " id='" + id + "' onclick='MoveStones(this)'>" + pitStones(n) + "<b class='count'>" + n + "</b></div>";
}

function storeHtml(cls, id, n, mark) {
    return "<div class='store " + cls + (mark ? " " + mark : "") + "' id='" + id + "'><b class='count'>" + n + "</b>" + storeStones(n) + "</div>";
}

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
}

function barVisible() {
    if (online) return !!(barWants[0] && barWants[1]);
    return showBar;
}

function barButtonLabel() {
    if (!online) return showBar ? "Hide score bar" : "Show score bar";
    var mine = !!barWants[myPlayer];
    var theirs = !!barWants[1 - myPlayer];
    if (mine && theirs) return "Hide score bar";
    if (mine) return "Waiting for opponent";
    return "Show score bar";
}

function toggleBar() {
    if (online) {
        if (typeof sendOnline === "function") sendOnline({ type: "bar", want: !barWants[myPlayer] });
        return;
    }
    showBar = !showBar;
    if (board.length && !animating) refresh();
}

// Draws the board. With no arguments it draws the real game. The animation passes in a board that
// is half way through a move, plus marks: { src: slot, drop: slot, cap: [slots] }.
function render(shownBoard, marks) {
    var bd = shownBoard || board;
    marks = marks || {};
    var canClick = !animating && !gameOver && !(vsComputer && current === 1) && !(online && current !== myPlayer);
    function markFor(slot) {                        // the CSS classes that tint one pit or store
        var names = [];
        if (marks.src === slot) names.push("src");
        if (marks.drop === slot) names.push("drop");
        if (marks.cap && marks.cap.indexOf(slot) >= 0) names.push("cap");
        if (!animating && lastMove) {               // where the last move started and ended
            if (lastMove.from === slot) names.push("lastFrom");
            if (lastMove.end === slot) names.push("lastTo");
        }
        return names.join(" ");
    }
    var pits = "<div class='pits'>";
    for (var c = 1; c <= 6; c++) {                                        // top row: ids 1..6 -> slots 12..7
        pits += pitHtml(c, bd[13 - c], canClick && current === 0 && bd[13 - c] > 0, markFor(13 - c));
    }
    for (var d = 0; d < 6; d++) {                                         // bottom row: ids 7..12 -> slots 0..5
        pits += pitHtml(7 + d, bd[d], canClick && current === 1 && bd[d] > 0, markFor(d));
    }
    pits += "</div>";
    var pct = 50 + 50 * Math.max(-24, Math.min(24, evaluation)) / 24;     // A's share of the evaluation bar
    var barHtml = "";
    if (bd.length > 0) {
        if (barVisible()) {
            barHtml = "<div class='evl'><span>A</span><div class='evlTrack'><div class='evlFill' style='width:" + pct +
                "%'></div></div><span>B</span><em>" + evaluation + "</em></div>";
        }
        var waiting = online && barWants[myPlayer] && !barWants[1 - myPlayer];
        var offered = online && barWants[1 - myPlayer] && !barWants[myPlayer];
        barHtml += "<div class='barToggle'><button type='button' class='ghost mini' onclick='toggleBar()' title='" +
            (offered ? "Your opponent wants to see who is ahead" : (waiting ? "Click to take back your request" : "")) + "'>" + barButtonLabel() + "</button>" +
            (offered ? "<span>Your opponent wants the score bar</span>" : "") +
            (waiting ? "<span>It appears when you both want it</span>" : "") + "</div>";
    }
    var note = (lastMove && !animating) ? escapeHtml(lastMove.text) : "&nbsp;";
    var playing = bd.length > 0 && !gameOver && !animating;
    var quiet = (!online && !vsComputer) || (online ? !sawOnlineMove : moveLog.length === 0);
    var resignButton = playing
        ? "<button type='button' class='ghost' onclick='askResign()'>" + (quiet ? "Cancel" : "Resign") + "</button>" : "";
    document.getElementById("aa").innerHTML =
        "<div class='turns'>" + torA.outerHTML + torB.outerHTML + "</div>" +
        (online && !gameOver ? "<div id='clock' class='clock'></div>" : "") +
        barHtml +
        "<div class='board'>" + storeHtml("storeA", 0, bd[STORE_A], markFor(STORE_A)) + pits +
        storeHtml("storeB", 13, bd[STORE_B], markFor(STORE_B)) + "</div>" +
        "<div class='moveNote'>" + note + "</div>" +
        "<div class='belowBoard'><button type='button' class='ghost' onclick='ShowRules()'>Rules</button>" +
        resignButton + "</div>";
    torA = document.getElementById("100");
    torB = document.getElementById("101");
    if (typeof paintClock === "function") paintClock();
}

// ---------- animation: show every stone of a move travelling, so you can follow what happened ----------

// The same sowing as applyMove, but it also reports the order the stones land in.
// Returns { taken, drops, end, extra, capture } where drops is the list of slots, one per stone.
function sowSteps(b, player, pit) {
    var myStore = player === 0 ? STORE_A : STORE_B;
    var oppStore = player === 0 ? STORE_B : STORE_A;
    var nb = b.slice();
    var taken = nb[pit], stones = taken, pos = pit, drops = [];
    nb[pit] = 0;
    while (stones > 0) {
        pos = (pos + 1) % 14;
        if (pos === oppStore) continue;
        nb[pos]++;
        drops.push(pos);
        stones--;
    }
    var extra = pos === myStore, capture = null;
    if (!extra) {
        var ownPit = player === 0 ? (pos >= 7 && pos <= 12) : (pos >= 0 && pos <= 5);
        if (ownPit && nb[pos] === 1) capture = { pit: pos, opp: 12 - pos, count: nb[12 - pos] + 1 };
    }
    return { taken: taken, drops: drops, end: pos, extra: extra, capture: capture };
}

function slotElementId(slot) {                       // which html id belongs to a board slot
    if (slot === STORE_A) return 0;
    if (slot === STORE_B) return 13;
    return slot >= 7 ? 13 - slot : 7 + slot;
}

function reducedMotion() {
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

function moverLabel(player) {
    if (online) return player === myPlayer ? "You" : ((onlineNames && onlineNames[player]) || "Your opponent");
    if (vsComputer) return player === 1 ? "Computer" : "You";
    return player === 0 ? "Player A" : "Player B";
}

function describeMove(player, pit, seq) {            // the sentence shown under the board
    var who = moverLabel(player);
    var column = pit >= 7 ? 13 - pit : pit + 1;      // counted from the left, in either row
    var text = who + " played column " + column + " (" + seq.taken + (seq.taken === 1 ? " stone)" : " stones)");
    if (seq.extra) text += " and " + (who === "You" ? "get" : "gets") + " another turn";
    else if (seq.capture) text += " and captured " + seq.capture.count + (seq.capture.count === 1 ? " stone" : " stones");
    return text + ".";
}

function cancelAnimation() {
    animGen++;
    animating = false;
    pendingAfter = [];
    lastMove = null;
}

// Run something once no animation is playing (online: the next board has to wait for the one on screen).
function afterAnimation(work) {
    if (animating) pendingAfter.push(work); else work();
}

function runPending() {
    while (!animating && pendingAfter.length > 0) pendingAfter.shift()();
}

function showCallout(text, bad) {                    // a short message over the board; it stays put while stones move
    var old = document.querySelector("body > .callout");
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var tag = document.createElement("div");
    tag.className = "callout" + (bad ? " bad" : "");
    tag.textContent = text;
    document.body.appendChild(tag);
    setTimeout(function () { if (tag.parentNode) tag.parentNode.removeChild(tag); }, 1600);
}

// One stone flies from one pit to the next. The little number is how many are still in the hand.
function flyStone(fromSlot, toSlot, count, ms, colorClass, then) {
    var boardEl = document.querySelector("#aa .board");
    var a = document.getElementById(slotElementId(fromSlot));
    var b = document.getElementById(slotElementId(toSlot));
    if (!boardEl || !a || !b || !boardEl.animate) { setTimeout(then, ms); return; }
    var box = boardEl.getBoundingClientRect(), ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    var size = Math.max(20, Math.min(ra.width, ra.height) * 0.3);
    var x0 = ra.left + ra.width / 2 - box.left - size / 2, y0 = ra.top + ra.height / 2 - box.top - size / 2;
    var x1 = rb.left + rb.width / 2 - box.left - size / 2, y1 = rb.top + rb.height / 2 - box.top - size / 2;
    var lift = Math.min(46, Math.hypot(x1 - x0, y1 - y0) * 0.3);
    var stone = document.createElement("i");
    stone.className = "flyStone " + colorClass;
    stone.style.width = stone.style.height = size + "px";
    stone.innerHTML = "<b>" + count + "</b>";
    boardEl.appendChild(stone);
    var finished = false;
    function end() {
        if (finished) return;
        finished = true;
        if (stone.parentNode) stone.parentNode.removeChild(stone);
        then();
    }
    var motion = stone.animate([
        { transform: "translate(" + x0 + "px," + y0 + "px) scale(1)" },
        { transform: "translate(" + (x0 + x1) / 2 + "px," + ((y0 + y1) / 2 - lift) + "px) scale(1.4)", offset: 0.5 },
        { transform: "translate(" + x1 + "px," + y1 + "px) scale(1)" }
    ], { duration: ms, easing: "ease-in-out", fill: "forwards" });
    motion.onfinish = end;
    setTimeout(end, ms + 150);                       // safety net in case the browser never reports "finished"
}

// Plays one move on screen, then calls done(), which should store the real new board.
// before/after are the boards before and after the move. If something does not add up, or the
// person asked their device for less motion, the move simply happens at once.
function animateMove(before, player, pit, after, done) {
    var seq = sowSteps(before, player, pit);
    var consistent = JSON.stringify(applyMove(before, player, pit).board) === JSON.stringify(after);
    var gen = ++animGen;
    lastMove = null;

    function finish() {
        if (gen !== animGen) return;
        animating = false;
        lastMove = { from: pit, end: seq.end, text: describeMove(player, pit, seq) };
        done();
        if (seq.extra) showCallout("Extra turn!");
        else if (seq.capture) showCallout("Capture! +" + seq.capture.count);
        runPending();
    }
    if (!consistent || reducedMotion() || seq.drops.length === 0) { animating = false; finish(); return; }

    animating = true;
    var color = player === 0 ? "s1" : "s0";          // blue for A, red for B, like the evaluation bar
    var shown = before.slice();
    shown[pit] = 0;
    var inHand = seq.taken, from = pit, i = 0;
    var perStone = Math.max(110, Math.min(230, 1700 / seq.drops.length));
    render(shown, { src: pit });                     // the picked up pit empties first

    function next() {
        if (gen !== animGen) return;
        if (i >= seq.drops.length) { settle(); return; }
        var to = seq.drops[i];
        flyStone(from, to, inHand, perStone, color, function () {
            if (gen !== animGen) return;
            shown[to]++;
            inHand--;
            i++;
            from = to;
            render(shown, { drop: to });
            setTimeout(next, 30);
        });
    }

    function settle() {                              // the last stone has landed
        if (!seq.capture) { setTimeout(finish, 260); return; }
        var cap = seq.capture, myStore = player === 0 ? STORE_A : STORE_B;
        render(shown, { cap: [cap.pit, cap.opp] });  // both pits flash, then everything goes to the store
        setTimeout(function () {
            if (gen !== animGen) return;
            flyStone(cap.opp, myStore, cap.count, 420, color, function () {
                if (gen !== animGen) return;
                render(after, { drop: myStore });
                setTimeout(finish, 260);
            });
        }, 520);
    }

    setTimeout(next, 280);
}

function resultButton(label, kind, onClick, id) {
    var button = document.createElement("button");
    button.type = "button";
    button.className = kind;
    button.textContent = label;
    if (id) button.id = id;
    button.onclick = onClick;
    return button;
}

// Who won, plus what you can do next. Online, a new game starts only after both players agree.
function fillResult(el, title) {
    el.className = "Win-H";
    el.textContent = "";
    var card = document.createElement("div");
    card.className = "winCard";
    var heading = document.createElement("strong");
    heading.textContent = title;
    var note = document.createElement("span");
    note.id = "resultNote";
    var actions = document.createElement("div");
    actions.className = "winActions";
    if (online) {
        var mine = typeof rematchWants !== "undefined" && rematchWants[myPlayer];
        actions.appendChild(resultButton(mine ? "Waiting..." : "Play again", "Start", askRematch, "rematchBtn"));
        actions.appendChild(resultButton("Leave", "ghost", leaveRoom));
        if (mine) actions.firstChild.disabled = true;
    } else {
        actions.appendChild(resultButton("Play again", "Start", showBoard));
        actions.appendChild(resultButton("Main menu", "ghost", backToMenu));
    }
    card.appendChild(heading);
    card.appendChild(note);
    card.appendChild(actions);
    el.appendChild(card);
    updateResultPrompt();
}

function rematchText() {
    var wants = typeof rematchWants !== "undefined" ? rematchWants : [false, false];
    var name = (onlineNames && onlineNames[1 - myPlayer]) || "The other player";
    if (wants[myPlayer] && !wants[1 - myPlayer]) return "Waiting for " + name + " to agree.";
    if (wants[1 - myPlayer] && !wants[myPlayer]) return name + " wants to play again.";
    return "Both players have to agree to play again.";
}

function updateResultPrompt() {
    var note = document.getElementById("resultNote");
    if (!note) return;
    note.textContent = online ? rematchText() : "Play again, or go back to the menu.";
    var play = document.getElementById("rematchBtn");
    if (!play || typeof rematchWants === "undefined") return;
    play.textContent = rematchWants[myPlayer] ? "Waiting..." : "Play again";
    play.disabled = !!rematchWants[myPlayer];
}

// Leave the finished board and go back to the start screen.
function backToMenu() {
    cancelAnimation();
    board = [];
    moveLog = [];
    gameOver = true;
    lastMove = null;
    draw.className = "Win";
    winA.className = "Win";
    winB.className = "Win";
    torA.style.display = "none";
    torB.style.display = "none";
    if (typeof startScreenHtml === "string") gameDiv.innerHTML = startScreenHtml;
    updateLeaveGuard();
    updateModeButton();
}

function checkGameOver() {
    if (typeof opponentLeft !== "undefined" && opponentLeft) return;   // they left: no "play again" banner
    var el = null, title = "";
    if (board[STORE_A] > 24) {
        el = winA;
        title = "Player A wins!";
    } else if (board[STORE_B] > 24) {
        el = winB;
        title = "Player B wins!";
    } else if (board[STORE_A] === 24 && board[STORE_B] === 24) {
        el = draw;
        title = "Draw";
    }
    if (!el) return;
    gameOver = true;
    if (el.className === "Win-H") return;          // already showing, so a refresh does not rebuild the buttons
    draw.className = "Win";
    winA.className = "Win";
    winB.className = "Win";
    fillResult(el, title);
}

function refresh() {
    evaluation = barVisible() ? minimax(board, current, EVAL_DEPTH, -Infinity, Infinity) : 0;
    render();
    torA.className = current === 0 ? "tor" : "notTurn";
    torB.className = current === 1 ? "tor" : "notTurn";
    checkGameOver();
    if (gameOver) saveComputerGameOnce();
    updateModeButton();
    updateLeaveGuard();
    if (!gameOver && vsComputer && current === 1) {
        setTimeout(function () {
            if (vsComputer && current === 1 && !gameOver && !animating && !resigning) playMove(computerMove(board));
        }, 600);
    }
}

// When a game against the computer ends, send it to the server so it is kept in the history.
// online.js does the sending (it knows the login); nothing happens if nobody is logged in.
function saveComputerGameOnce(resigned) {
    if (!countable || online || savedGame) return Promise.resolve();
    savedGame = true;
    if (typeof saveComputerGame !== "function") return Promise.resolve();
    var pending = saveComputerGame(LEVELS[levelIndex].key, moveLog.slice(), !!resigned);
    return pending && typeof pending.then === "function" ? pending : Promise.resolve();
}

// ---------- resigning ----------

var resigning = false;     // true while the "are you sure?" question is open

// What giving up looks like: the other side's store is filled to 25, so the game is over and they won.
function resignBoard(b, player) {
    var nb = b.slice();
    nb[player === 0 ? STORE_B : STORE_A] = 25;
    return nb;
}

// Warn the browser before the page closes in the middle of a game that would be lost.
function updateLeaveGuard() {
    var live = !gameOver && board.length > 0 && (online ? roomStarted : (countable && moveLog.length > 0));
    window.onbeforeunload = live ? function (event) { event.preventDefault(); event.returnValue = ""; } : null;
}

// A same-screen game between two people is not saved, so stopping it has no winner.
// A game nobody has moved in is the same: it just goes away.
function unscoredStop() {
    return (!online && !vsComputer) || (online ? !sawOnlineMove : moveLog.length === 0);
}

function cancelThisGame() {
    resigning = false;
    cancelAnimation();
    if (online) { leaveRoom(); return; }     // the room closes; nobody is given a win
    gameOver = true;
    board = [];
    moveLog = [];
    lastMove = null;
    draw.className = "Win";
    winA.className = "Win";
    winB.className = "Win";
    torA.style.display = "none";
    torB.style.display = "none";
    if (typeof startScreenHtml === "string") gameDiv.innerHTML = startScreenHtml;
    updateLeaveGuard();
    updateModeButton();
}

function askResign() {
    if (gameOver || animating || resigning) return;
    if (unscoredStop() && (online ? !sawOnlineMove : moveLog.length === 0)) {
        cancelThisGame();                     // nothing was played: no question, no result
        return;
    }
    resigning = true;
    if (unscoredStop()) {
        openModal({
            title: "Cancel this game?",
            body: "The game stops. Nobody wins or loses.",
            buttons: [
                { label: "Keep playing", kind: "ghost", onClick: function () { resigning = false; } },
                { label: "Cancel", kind: "Start", onClick: function () { cancelThisGame(); } }
            ]
        });
        return;
    }
    openModal({
        title: "Resign this game?",
        body: online
            ? "You lose, and your opponent wins. This cannot be undone."
            : "You lose this game" + (countable && token ? ", and it is saved to your history as a loss" : "") + ". This cannot be undone.",
        buttons: [
            { label: "Keep playing", kind: "ghost", onClick: function () { resigning = false; } },
            { label: "Resign", kind: "Start", onClick: doResign }
        ]
    });
}

// Stop a game against the computer. With recordLoss, it is saved as a loss (a resignation).
// Logging out uses this too, so the computer cannot keep playing after the account is gone.
function giveUpComputerGame(recordLoss) {
    if (online || !vsComputer || gameOver || board.length === 0) return;
    cancelAnimation();
    resigning = false;
    if (recordLoss && countable) {
        board = resignBoard(board, 0);          // you are always A against the computer
        computerGaveUp = true;
        lastMove = { from: -1, end: -1, text: "You resigned." };
        gameOver = true;
        var pending = saveComputerGameOnce(true);   // before refresh, which would otherwise save it as an ordinary game
        refresh();
        return pending;
    }
    gameOver = true;
    board = [];
    moveLog = [];
    if (typeof startScreenHtml === "string") gameDiv.innerHTML = startScreenHtml;
    updateLeaveGuard();
    updateModeButton();
}

function doResign() {
    resigning = false;
    if (unscoredStop()) { cancelThisGame(); return; }
    if (online) { sendOnline({ type: "resign" }); return; }
    if (gameOver || animating) return;
    if (vsComputer) { giveUpComputerGame(true); return; }
}

function playMove(pit) {
    if (online) { sendOnline({ type: "move", pit: pit }); return; }
    if (animating) return;
    moveLog.push(pit);
    var player = current;
    var r = applyMove(board, player, pit);
    animateMove(board, player, pit, r.board, function () {     // shows the stones moving, then:
        board = r.board;
        current = nextPlayer(board, player, r.extra);
        refresh();
    });
}

function MoveStones(moved) {
    if (gameOver || resigning) return;
    if (animating) { showCallout("Wait for the stones to land.", true); return; }
    if (vsComputer && current === 1) { showCallout("Wait for the computer.", true); return; }
    if (online && current !== myPlayer) { showCallout("Wait for your turn.", true); return; }
    var id = Number(moved.id);
    var pit = id <= 6 ? 13 - id : id - 7;     // html id -> board slot
    var mine = current === 0 ? (pit >= 7 && pit <= 12) : (pit >= 0 && pit <= 5);
    if (!mine) { showCallout("That pit is not yours.", true); return; }
    if (board[pit] === 0) { showCallout("That pit is empty.", true); return; }
    playMove(pit);
}

// ---------- opponent button (created here, so the HTML file needs no change) ----------

// A game that is still going keeps the opponent that was chosen for it.
function modeLocked() {
    return !online && board.length > 0;     // also while the result is up, until Play again or Main menu
}

function updateModeButton() {
    var locked = modeLocked();
    modeBtn.disabled = locked;
    modeBtn.title = locked ? (gameOver ? "Use Play again or Main menu" : "Finish this game before changing the opponent") : "";
    modeBtn.textContent = vsComputer
        ? "Opponent: Computer" + (locked ? "" : " (click to play 2 players)")
        : "Opponent: Human" + (locked ? "" : " (click to play against the computer)");
    updateDifficultyButton();
    if (typeof updateOnlineButton === "function") updateOnlineButton();
}

function toggleMode() {
    if (modeLocked()) return;
    vsComputer = !vsComputer;
    countable = vsComputer;
    updateModeButton();
}

// ---------- difficulty button (only shown while playing the computer) ----------

// While a game that will be saved is being played, the level is locked, so a loss cannot be
// turned into a win by making the computer weaker half way through.
function difficultyLocked() {
    return countable && moveLog.length > 0 && !gameOver;
}

function updateDifficultyButton() {
    var locked = difficultyLocked();
    diffRow.classList.toggle("show", vsComputer && !online);
    diffRow.querySelectorAll("button").forEach(function (button, i) {
        button.disabled = locked;
        button.className = i === levelIndex ? "Start" : "ghost";
        button.title = locked ? "Start a new game to change the difficulty" : "";
    });
    diffLock.style.display = locked && vsComputer && !online ? "" : "none";
}

function changeDifficulty(index) {
    if (difficultyLocked()) return;
    levelIndex = index;
    updateDifficultyButton();
}

var modeBtn = document.createElement("button");
modeBtn.id = "mode";
modeBtn.type = "button";
modeBtn.className = "Start";
modeBtn.onclick = toggleMode;
var diffRow = document.createElement("div");
diffRow.id = "difficulty";
diffRow.className = "diffRow";
var diffLabel = document.createElement("span");
diffLabel.className = "diffLabel";
diffLabel.textContent = "Difficulty";
diffRow.appendChild(diffLabel);
LEVELS.forEach(function (level, i) {
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = level.name;
    button.onclick = function () { changeDifficulty(i); };
    diffRow.appendChild(button);
});
var diffLock = document.createElement("p");
diffLock.className = "diffLock";
diffLock.textContent = "Locked until the next game";
var modeStack = document.createElement("div");
modeStack.className = "modeStack";
modeStack.appendChild(modeBtn);
modeStack.appendChild(diffRow);
modeStack.appendChild(diffLock);
var playChoices = document.createElement("div");
playChoices.className = "playChoices";
playChoices.appendChild(modeStack);
var gameDiv = document.getElementById("aa");
gameDiv.parentNode.insertBefore(playChoices, gameDiv);
updateModeButton();

// ---------- dialog: one reusable popup (replaces alert / prompt) ----------

var modalEl = document.getElementById("modal");
var modalGen = 0;               // changes every time a dialog opens, so a button can tell if its handler opened another one
var modalReturnFocus = null;

function modalNode(tag, text, cls) {
    var node = document.createElement(tag);
    if (text) node.textContent = text;
    if (cls) node.className = cls;
    return node;
}

// opts.title   : heading text
// opts.body    : a string, a DOM node, or an array of those
// opts.buttons : [{ label, kind: "Start" (gold) | "ghost" (quiet), onClick }]
//                onClick may return false to keep the dialog open.
// opts.focus   : element to focus first (default: the first gold button)
// opts.wide    : true for a wider card (the owner's tables)
function openModal(opts) {
    modalGen++;
    modalReturnFocus = document.activeElement;
    modalEl.firstElementChild.classList.toggle("wide", !!opts.wide);     // wide card, for tables
    document.getElementById("modalTitle").textContent = opts.title || "";

    var body = document.getElementById("modalBody");
    body.textContent = "";
    [].concat(opts.body || []).forEach(function (part) {
        body.appendChild(typeof part === "string" ? modalNode("p", part) : part);
    });

    var actions = document.getElementById("modalActions");
    actions.textContent = "";
    var primary = null;
    (opts.buttons || [{ label: "OK", kind: "Start" }]).forEach(function (spec) {
        var button = modalNode("button", spec.label, spec.kind || "ghost");
        button.type = "button";
        button.onclick = function () {
            var gen = modalGen;
            var result = spec.onClick ? spec.onClick() : undefined;
            if (result !== false && gen === modalGen) closeModal();
        };
        if (!primary && spec.kind === "Start") primary = button;
        actions.appendChild(button);
    });

    modalEl.hidden = false;
    body.parentNode.scrollTop = 0;
    (opts.focus || primary || document.getElementById("modalX")).focus({ preventScroll: true });
}

function closeModal() {
    if (modalEl.hidden) return;
    modalEl.hidden = true;
    if (modalReturnFocus && modalReturnFocus.focus && document.body.contains(modalReturnFocus)) {
        modalReturnFocus.focus();
    }
    modalReturnFocus = null;
}

// Simple message with one OK button.
function showMessage(title, text) {
    openModal({ title: title, body: text, buttons: [{ label: "OK", kind: "Start" }] });
}

document.getElementById("modalX").onclick = closeModal;
modalEl.addEventListener("mousedown", function (event) {
    if (event.target === modalEl) closeModal();        // click on the dark area outside the card
});
document.addEventListener("keydown", function (event) {
    if (modalEl.hidden) return;
    if (event.key === "Escape") { closeModal(); return; }
    if (event.key !== "Tab") return;                   // keep Tab inside the dialog
    var items = modalEl.querySelectorAll("button, input");
    if (items.length === 0) return;
    var first = items[0], last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});

// ---------- rules ----------

function ShowRules() {
    function section(title, tag, items) {
        var list = modalNode(tag);
        items.forEach(function (text) { list.appendChild(modalNode("li", text)); });
        return [modalNode("h3", title), list];
    }

    var body = [].concat(
        [modalNode("p", "Two players share 48 stones. Fill your store with more than half of them to win.")],
        section("The board", "ul", [
            "Each player has six pits and one store. Player A plays the top row, with the store on the left. Player B plays the bottom row, with the store on the right.",
            "Every pit starts with 4 stones and both stores start empty. Player A goes first."
        ]),
        section("On your turn", "ol", [
            "Pick one of your own pits that has at least one stone. You can never pick from a store or from your opponent's pits.",
            "Pick up every stone in that pit and drop them one at a time into the pits that follow, moving toward your own store.",
            "Your own store counts as a pit, so drop a stone in it when you pass it. If you still have stones, keep going along your opponent's side, but skip their store.",
            "Your turn ends when your hand is empty. If your last stone lands in a pit that already had stones, you do not pick them up. The turn simply passes."
        ]),
        section("Special moves", "ul", [
            "Extra turn: if your last stone lands in your own store, you play again.",
            "Capture: if your last stone lands in an empty pit on your own side, you take that stone and every stone in the pit opposite it, and put them all in your store."
        ]),
        section("Winning", "ul", [
            "The first player to hold more than half of the stones in their store (25 or more) wins right away.",
            "If both stores end on 24, the game is a draw.",
            "If a player has no stones left in their pits, their turn is skipped and the other player keeps playing."
        ])
    );

    var tip = modalNode("div", null, "tip");
    tip.appendChild(modalNode("strong", "Good to know: "));
    tip.appendChild(document.createTextNode(
        "Show score bar reveals who is ahead (blue is Player A, red is Player B). On this computer the switch is yours. Online, the bar appears only when both players turn it on. " +
        "Online, each turn lasts 30 seconds, and the clock starts once the stones have landed. " +
        "Clicking an empty pit, or a pit that is not yours, explains why that move is not allowed. " +
        "The Opponent button chooses a friend on this screen or the computer, which plays Player B. That choice stays until the game is over. " +
        "Against the computer, Easy, Medium or Hard sits under that button, and if you are logged in the game is saved to your history. " +
        "\"Play online\" lets you play a friend on another device."));
    body.push(tip);

    openModal({
        title: "How to play Mancala",
        body: body,
        buttons: [{ label: "Got it", kind: "Start" }]
    });
}