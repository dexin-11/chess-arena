// 联机撤回逻辑测试 —— 覆盖四种棋的 3 秒撤回、超时/错方/对手已走拒绝
// 做法：直接实例化 Room，注入假 WebSocket 连接并捕获广播消息。
// 运行：node test_undo.mjs

import { Room } from './src/room.js';
import * as Chess from './src/chess.js';
import * as Xiangqi from './src/xiangqi.js';
import * as Ultimate from './src/ultimate.js';

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function makeRoom() {
  const room = new Room({}, {});
  const sent = [];
  const makeConn = (color) => ({
    ws: {
      readyState: 1,
      send(data) { sent.push(JSON.parse(data)); },
    },
    color,
    latency: 10,
    online: true,
  });
  room.connections.set(1, makeConn('black'));
  room.connections.set(2, makeConn('white'));
  room.blackPlayer = 1;
  room.whitePlayer = 2;
  room.gameOver = false;
  room.winner = null;
  room.draw = false;
  return { room, sent };
}

function resetRoom(room, gameType, firstColor) {
  room.gameType = gameType;
  room.gameOver = false;
  room.winner = null;
  room.draw = false;
  room.lastMove = null;
  room.undoSnapshot = null;
  room.currentTurn = firstColor;
  if (gameType === 'chess') room.initChessState();
  else if (gameType === 'xiangqi') room.initXiangqiState();
  else if (gameType === 'ultimate') room.initUltimateState();
  else room.board = Array.from({ length: 15 }, () => Array(15).fill(null));
}

function boardOf(room) {
  if (room.gameType === 'chess') return room.chessBoard;
  if (room.gameType === 'xiangqi') return room.xiangqiBoard;
  if (room.gameType === 'ultimate') return room.ultimateBoard;
  return room.board;
}

/** 找到当前行棋方的第一步合法走法并构造消息 */
function firstMove(room, gameType) {
  const board = boardOf(room);
  if (gameType === 'gomoku') return { type: 'move', row: 0, col: 0 };
  if (gameType === 'ultimate') {
    const m = Ultimate.getLegalMoves(board, room.ultimateWinners, room.ultimateForcedBoard)[0];
    return { type: 'move', b: m.b, r: m.r, c: m.c };
  }
  const getMoves = gameType === 'chess' ? Chess.getLegalMoves : Xiangqi.getLegalMoves;
  const state = gameType === 'chess' ? room.chessState : room.xiangqiState;
  for (let r = 0; r < board.length; r++) {
    for (let c = 0; c < board[r].length; c++) {
      const piece = board[r][c];
      if (!piece || piece.color !== room.currentTurn) continue;
      const moves = getMoves(board, r, c, state);
      if (moves.length) {
        const m = moves[0];
        const msg = { type: 'move', from: { r: m.from.r, c: m.from.c }, to: { r: m.to.r, c: m.to.c } };
        if (m.special) msg.special = m.special;
        if (m.special === 'promotion') msg.promotionPiece = 'q';
        return msg;
      }
    }
  }
  throw new Error('未找到合法走法: ' + gameType);
}

function testType(gameType, firstColor, moverId, moverColor) {
  const { room, sent } = makeRoom();
  resetRoom(room, gameType, firstColor);
  room.connections.get(moverId).color = moverColor;
  const before = JSON.parse(JSON.stringify(boardOf(room)));
  const beforeTurn = room.currentTurn;

  room.handleMessage(moverId, JSON.stringify(firstMove(room, gameType)));
  const afterMove = JSON.stringify(boardOf(room));
  assert(afterMove !== JSON.stringify(before), gameType + ': 走子后棋盘应变化');
  assert(room.undoSnapshot && room.undoSnapshot.color === moverColor, gameType + ': 应保存撤回快照');
  assert(room.currentTurn !== beforeTurn, gameType + ': 走子后应切换回合');

  sent.length = 0;
  room.handleMessage(moverId, JSON.stringify({ type: 'undo' }));
  assert(JSON.stringify(boardOf(room)) === JSON.stringify(before), gameType + ': 撤回后棋盘应恢复');
  assert(room.currentTurn === beforeTurn, gameType + ': 撤回后回合应恢复');
  assert(room.undoSnapshot === null, gameType + ': 撤回后快照应清空');
  assert(sent.some((m) => m.type === 'undoApplied'), gameType + ': 应广播 undoApplied');
  assert(sent.some((m) => m.type === 'sync'), gameType + ': 应广播权威 sync');
  console.log('  ✓ ' + gameType + ' 撤回成功');
}

function testRejections() {
  // 超时拒绝
  {
    const { room, sent } = makeRoom();
    resetRoom(room, 'gomoku', 'black');
    room.handleMessage(1, JSON.stringify({ type: 'move', row: 0, col: 0 }));
    room.undoSnapshot.at = Date.now() - 3001;
    const board = JSON.stringify(room.board);
    sent.length = 0;
    room.handleMessage(1, JSON.stringify({ type: 'undo' }));
    assert(JSON.stringify(room.board) === board, '超时撤回应被拒绝');
    assert(!sent.some((m) => m.type === 'undoApplied'), '超时不应广播 undoApplied');
    assert(room.undoSnapshot === null, '超时后应清空快照');
    console.log('  ✓ 超过 3 秒拒绝');
  }
  // 非走子方拒绝
  {
    const { room } = makeRoom();
    resetRoom(room, 'gomoku', 'black');
    room.handleMessage(1, JSON.stringify({ type: 'move', row: 0, col: 0 }));
    const board = JSON.stringify(room.board);
    room.handleMessage(2, JSON.stringify({ type: 'undo' }));
    assert(JSON.stringify(room.board) === board, '对手不能撤回别人的走子');
    console.log('  ✓ 非走子方拒绝');
  }
  // 对手已走拒绝
  {
    const { room } = makeRoom();
    resetRoom(room, 'gomoku', 'black');
    room.handleMessage(1, JSON.stringify({ type: 'move', row: 0, col: 0 }));
    room.handleMessage(2, JSON.stringify({ type: 'move', row: 1, col: 1 }));
    const board = JSON.stringify(room.board);
    room.handleMessage(1, JSON.stringify({ type: 'undo' }));
    assert(JSON.stringify(room.board) === board, '对手已走时不能撤回');
    console.log('  ✓ 对手已走拒绝');
  }
  // 终局拒绝
  {
    const { room } = makeRoom();
    resetRoom(room, 'gomoku', 'black');
    for (let i = 0; i < 4; i++) {
      room.handleMessage(1, JSON.stringify({ type: 'move', row: 0, col: i }));
      room.handleMessage(2, JSON.stringify({ type: 'move', row: 1, col: i }));
    }
    room.handleMessage(1, JSON.stringify({ type: 'move', row: 0, col: 4 }));
    assert(room.gameOver, '五子连五应终局');
    const board = JSON.stringify(room.board);
    room.handleMessage(1, JSON.stringify({ type: 'undo' }));
    assert(JSON.stringify(room.board) === board, '终局后不能撤回');
    console.log('  ✓ 终局拒绝');
  }
}

console.log('联机撤回测试：');
testType('gomoku', 'black', 1, 'black');
testType('chess', 'white', 2, 'white');
testType('xiangqi', 'red', 1, 'red');
testType('ultimate', 'black', 1, 'black');
testRejections();
console.log('全部通过');
