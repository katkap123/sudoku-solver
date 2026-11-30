"use strict";

const crypto = require("node:crypto");

const {
  onCall,
  HttpsError
} = require("firebase-functions/v2/https");

const {
  onValueWritten
} = require("firebase-functions/v2/database");

const {
  onTaskDispatched
} = require("firebase-functions/v2/tasks");

const {
  onSchedule
} = require("firebase-functions/v2/scheduler");

const {
  getFunctions
} = require("firebase-admin/functions");

const admin = require("firebase-admin");

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.database();

const REGION = "us-central1";
const MAX_PLAYERS = 4;
const MAX_ROUNDS = 13;
const TRICK_CELEBRATION_DURATION_MS = 4000;

const CODE_LENGTH = 6;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

// --------------------------------------------------
// COMMON HELPERS
// --------------------------------------------------

function requireUser(request) {
  const uid = request.auth?.uid;

  if (!uid) {
    throw new HttpsError(
      "unauthenticated",
      "Please sign in before using multiplayer."
    );
  }

  return uid;
}

function validateName(value) {
  if (typeof value !== "string") {
    throw new HttpsError(
      "invalid-argument",
      "Player name is required."
    );
  }

  const name = value.trim();

  if (name.length < 1 || name.length > 24) {
    throw new HttpsError(
      "invalid-argument",
      "Player name must contain 1 to 24 characters."
    );
  }

  return name;
}

function validateCode(value) {
  if (typeof value !== "string") {
    throw new HttpsError(
      "invalid-argument",
      "Room code is required."
    );
  }

  const code = value.trim().toUpperCase();

  if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) {
    throw new HttpsError(
      "invalid-argument",
      "Invalid room code."
    );
  }

  return code;
}

function generateCode() {
  let code = "";

  for (let i = 0; i < CODE_LENGTH; i++) {
    const index = crypto.randomInt(CODE_CHARS.length);
    code += CODE_CHARS[index];
  }

  return code;
}

function shufflePlayers(ids) {
  const result = [...ids];

  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }

  return result;
}

function getRoundPlayerOrder(playerOrder, roundNumber) {
  const startingIndex =
    (roundNumber - 1) % MAX_PLAYERS;

  return [
    ...playerOrder.slice(startingIndex),
    ...playerOrder.slice(0, startingIndex)
  ];
}

function playerIds(room) {
  return Object.keys(room?.players || {});
}

function normalizeError(error) {
  if (error instanceof HttpsError) {
    throw error;
  }

  console.error("Card room operation failed:", error);

  throw new HttpsError(
    "internal",
    "Unable to complete the card room operation."
  );
}

// --------------------------------------------------
// CREATE CARD ROOM
// --------------------------------------------------

exports.createCardRoom = onCall(
  { region: REGION },
  async (request) => {
    try {
      const uid = requireUser(request);

      const playerName = validateName(
        request.data?.playerName
      );

      for (let attempt = 0; attempt < 10; attempt++) {
        const code = generateCode();
        const ref = db.ref(`cardRooms/${code}`);
        const now = Date.now();

        const room = {
          code,
          hostId: uid,
          status: "waiting",
          createdAt: now,
          updatedAt: now,
          roundNumber: 0,
          playerOrder: [],
          players: {
            [uid]: {
              uid,
              name: playerName,
              joinedAt: now,
              totalScore: 0
            }
          }
        };

        const result = await ref.transaction(
          current => {
            if (current !== null) {
              return undefined;
            }

            return room;
          },
          undefined,
          false
        );

        if (result.committed) {
          return {
            code,
            roomCode: code,
            hostId: uid,
            status: "waiting"
          };
        }
      }

      throw new HttpsError(
        "resource-exhausted",
        "Unable to generate a unique room code."
      );

    } catch (error) {
      normalizeError(error);
    }
  }
);

// --------------------------------------------------
// JOIN CARD ROOM
// --------------------------------------------------

exports.joinCardRoom = onCall(
  { region: REGION },
  async (request) => {
    try {
      const uid = requireUser(request);
      const code = validateCode(request.data?.code);

      const playerName = validateName(
        request.data?.playerName
      );

      const roomRef = db.ref(`cardRooms/${code}`);
      const now = Date.now();

      const initialSnapshot = await roomRef.get();
      const initialRoom = initialSnapshot.val();

      if (!initialRoom) {
        throw new HttpsError(
          "not-found",
          "Room not found."
        );
      }

      if (initialRoom.players?.[uid]) {
        return {
          code,
          roomCode: code,
          status: initialRoom.status,
          hostId: initialRoom.hostId,
          playerCount:
            Object.keys(initialRoom.players).length
        };
      }

      if (initialRoom.status !== "waiting") {
        throw new HttpsError(
          "failed-precondition",
          "This game has already started."
        );
      }

      if (
        Object.keys(initialRoom.players || {}).length >=
        MAX_PLAYERS
      ) {
        throw new HttpsError(
          "resource-exhausted",
          "Room already has four players."
        );
      }

      const result = await roomRef.transaction(
        room => {
          if (room === null) {
            return null;
          }

          if (room.players?.[uid]) {
            return room;
          }

          if (room.status !== "waiting") {
            return undefined;
          }

          const players = room.players || {};

          if (
            Object.keys(players).length >= MAX_PLAYERS
          ) {
            return undefined;
          }

          return {
            ...room,
            updatedAt: now,
            players: {
              ...players,
              [uid]: {
                uid,
                name: playerName,
                joinedAt: now,
                totalScore: 0
              }
            }
          };
        },
        undefined,
        false
      );

      if (
        !result.committed ||
        !result.snapshot.exists()
      ) {
        const snapshot = await roomRef.get();
        const room = snapshot.val();

        if (!room) {
          throw new HttpsError(
            "not-found",
            "Room not found."
          );
        }

        if (room.players?.[uid]) {
          return {
            code,
            roomCode: code,
            status: room.status,
            hostId: room.hostId,
            playerCount:
              Object.keys(room.players).length
          };
        }

        if (room.status !== "waiting") {
          throw new HttpsError(
            "failed-precondition",
            "This game has already started."
          );
        }

        if (
          Object.keys(room.players || {}).length >=
          MAX_PLAYERS
        ) {
          throw new HttpsError(
            "resource-exhausted",
            "Room already has four players."
          );
        }

        throw new HttpsError(
          "aborted",
          "Room changed during joining. Please retry."
        );
      }

      const room = result.snapshot.val();

      return {
        code,
        roomCode: code,
        status: room.status,
        hostId: room.hostId,
        playerCount:
          Object.keys(room.players || {}).length
      };

    } catch (error) {
      normalizeError(error);
    }
  }
);

// --------------------------------------------------
// START CARD GAME
// --------------------------------------------------

// --------------------------------------------------
// START CARD GAME
// --------------------------------------------------

exports.startCardGame = onCall(
  { region: REGION },
  async (request) => {
    try {
      const uid = requireUser(request);
      const code = validateCode(request.data?.code);

      const roomRef = db.ref(`cardRooms/${code}`);

      const snapshot = await roomRef.get();
      const initialRoom = snapshot.val();

      if (!initialRoom) {
        throw new HttpsError(
          "not-found",
          "Room not found."
        );
      }

      if (initialRoom.hostId !== uid) {
        throw new HttpsError(
          "permission-denied",
          "Only the host can start the game."
        );
      }

      if (initialRoom.status !== "waiting") {
        throw new HttpsError(
          "failed-precondition",
          "The game has already started."
        );
      }

      const ids = Object.keys(
        initialRoom.players || {}
      );

      if (ids.length !== MAX_PLAYERS) {
        throw new HttpsError(
          "failed-precondition",
          "Exactly four players are required."
        );
      }

      const order = shufflePlayers(ids);
      const now = Date.now();

      const result = await roomRef.transaction(
        room => {
          if (room === null) {
            console.info("Start game transaction received null", {
              code
            });
      
            return null;
          }
      
          if (room.hostId !== uid) {
            console.warn("Start game aborted: host mismatch", {
              code
            });
      
            return undefined;
          }
      
          if (room.status !== "waiting") {
            console.warn("Start game aborted: invalid status", {
              code,
              status: room.status
            });
      
            return undefined;
          }
      
          const currentIds = Object.keys(
            room.players || {}
          );
      
          if (currentIds.length !== MAX_PLAYERS) {
            console.warn("Start game aborted: invalid player count", {
              code,
              playerCount: currentIds.length
            });
      
            return undefined;
          }
      
          if (currentIds.some(id => !ids.includes(id))) {
            console.warn("Start game aborted: players changed", {
              code
            });
      
            return undefined;
          }
      
          console.info("Start game transaction validation passed", {
            code,
            playerCount: currentIds.length,
            botCount: Object.values(
              room.players || {}
            ).filter(player => player.isBot === true).length
          });
      
          return {
            ...room,
            status: "ready",
            playerOrder: order,
            roundNumber: 0,
            updatedAt: now
          };
        },
        undefined,
        false
      );
      
      console.info("Start game transaction result", {
        code,
        committed: result.committed,
        roomExists: result.snapshot.exists(),
        status: result.snapshot.val()?.status || null
      });

      if (
        !result.committed ||
        !result.snapshot.exists()
      ) {
        throw new HttpsError(
          "aborted",
          "Room changed before starting."
        );
      }

      return {
        code,
        roomCode: code,
        status: "ready",
        playerOrder: order
      };

    } catch (error) {
      normalizeError(error);
    }
  }
);
// --------------------------------------------------
// LEAVE CARD ROOM
// --------------------------------------------------

// --------------------------------------------------
// LEAVE CARD ROOM
// --------------------------------------------------

exports.leaveCardRoom = onCall(
  { region: REGION },
  async (request) => {
    try {
      const uid = requireUser(request);
      const code = validateCode(request.data?.code);

      const ref = db.ref(`cardRooms/${code}`);
      const now = Date.now();

      let playerRemoved = false;

      const result = await ref.transaction(
        room => {
          playerRemoved = false;

          if (room === null) {
            return null;
          }

          if (!room.players?.[uid]) {
            return undefined;
          }

          if (room.status !== "waiting") {
            return undefined;
          }

          delete room.players[uid];

          playerRemoved = true;

          // Identify remaining human players.
          const remainingHumanIds = Object.keys(
            room.players || {}
          ).filter(
            id => room.players[id].isBot !== true
          );

          // Delete the room when no humans remain.
          // Bots should not keep an empty lobby alive.
          if (remainingHumanIds.length === 0) {
            return null;
          }

          // Transfer ownership only to another human.
          if (room.hostId === uid) {

            remainingHumanIds.sort(
              (a, b) =>
                (room.players[a].joinedAt || 0) -
                (room.players[b].joinedAt || 0) ||
                a.localeCompare(b)
            );

            room.hostId = remainingHumanIds[0];
          }

          room.updatedAt = now;

          return room;
        },
        undefined,
        false
      );

      if (!result.committed || !playerRemoved) {
        throw new HttpsError(
          "failed-precondition",
          "Cannot leave this room. It may already be active."
        );
      }

      return {
        code,
        roomCode: code,
        left: true
      };

    } catch (error) {
      normalizeError(error);
    }
  }
);

// --------------------------------------------------
// CARD HELPERS
// --------------------------------------------------

const CARD_SUITS = ["H", "S", "D", "C"];

const CARD_RANKS = [
  "2", "3", "4", "5", "6", "7",
  "8", "9", "10", "J", "Q", "K", "A"
];

function createDeck() {
  const deck = [];

  for (const suit of CARD_SUITS) {
    for (const rank of CARD_RANKS) {
      deck.push({ suit, rank });
    }
  }

  return deck;
}

function shuffleDeck() {
  const deck = createDeck();

  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }

  return deck;
}

function isValidCard(card) {
  return (
    card !== null &&
    typeof card === "object" &&
    !Array.isArray(card) &&
    CARD_SUITS.includes(card.suit) &&
    CARD_RANKS.includes(card.rank)
  );
}

function cardId(card) {
  return `${card.suit}:${card.rank}`;
}

function cardRankValue(card) {
  return CARD_RANKS.indexOf(card.rank) + 2;
}

function determineTrickWinner(plays) {
  const leadSuit = plays[0].card.suit;

  function strength(card) {
    const rank = cardRankValue(card);

    // Hearts are always trump.
    if (card.suit === "H") {
      return 200 + rank;
    }

    // Lead suit beats other non-trump suits.
    if (card.suit === leadSuit) {
      return 100 + rank;
    }

    return rank;
  }

  return plays.reduce(
    (best, play) =>
      strength(play.card) > strength(best.card)
        ? play
        : best
  ).uid;
}

function determineGameWinners(playerOrder, totalScores) {
  const highestScore = Math.max(
    ...playerOrder.map(
      uid => totalScores[uid] || 0
    )
  );

  const winnerIds = playerOrder.filter(
    uid => (totalScores[uid] || 0) === highestScore
  );

  return {
    highestScore,
    winnerIds
  };
}

function validatePrediction(value, roundNumber) {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > roundNumber
  ) {
    throw new HttpsError(
      "invalid-argument",
      `Prediction must be between 0 and ${roundNumber}.`
    );
  }

  return value;
}

function validateRoundNumber(value) {
  if (
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_ROUNDS
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Round number must be between 1 and 13."
    );
  }

  return value;
}

// --------------------------------------------------
// AUTHORITATIVE GAME STATE
// --------------------------------------------------

async function getAuthoritativeGameState(code) {
  const snapshot = await db
    .ref(`cardGameState/${code}`)
    .get();

  const state = snapshot.val();

  if (!state) {
    throw new HttpsError(
      "failed-precondition",
      "Game state is unavailable. Start a new game."
    );
  }

  return state;
}

async function updateGameState(code, updater) {
  const stateRef = db.ref(`cardGameState/${code}`);

  let rejection = null;

  const result = await stateRef.transaction(
    state => {
      rejection = null;

      if (state === null) {
        return null;
      }

      try {
        return updater(state);

      } catch (error) {
        rejection = error;
        return undefined;
      }
    },
    undefined,
    false
  );

  if (!result.committed) {
    if (rejection) {
      throw rejection;
    }

    throw new HttpsError(
      "aborted",
      "Game state changed. Please retry."
    );
  }

  const state = result.snapshot.val();

  if (!state) {
    throw new HttpsError(
      "failed-precondition",
      "Game state is unavailable."
    );
  }

  return state;
}

// --------------------------------------------------
// GAME STATE DIAGNOSTIC
// --------------------------------------------------

exports.checkCardGameState = onCall(
  { region: REGION },
  async (request) => {
    try {
      const uid = requireUser(request);
      const code = validateCode(request.data?.code);

      const roomSnapshot = await db
        .ref(`cardRooms/${code}`)
        .get();

      const room = roomSnapshot.val();

      if (!room) {
        throw new HttpsError(
          "not-found",
          "Room not found."
        );
      }

      if (!room.players?.[uid]) {
        throw new HttpsError(
          "permission-denied",
          "You are not a member of this room."
        );
      }

      const state =
        await getAuthoritativeGameState(code);

      const order = state.playerOrder || [];

      const handCounts = {};

      for (const playerUid of order) {
        handCounts[playerUid] =
          (state.hands?.[playerUid] || []).length;
      }

      return {
        code,

        roomStatus: room.status,
        roomPhase: room.phase,
        roomRoundNumber: room.roundNumber,

        statePhase: state.phase,
        stateRoundNumber: state.roundNumber,

        playerCount: order.length,
        handCounts,

        startingPlayerId:
          state.startingPlayerId || null,

        currentPlayerId:
          state.currentPlayerId || null,

        playerOrder: order,

        roundPlayerOrder:
          state.roundPlayerOrder ||
          getRoundPlayerOrder(
            order,
            state.roundNumber
          ),

        trickNumber: state.trickNumber || 1,

        completedTrickCount:
          (state.completedTricks || []).length,

        totalScores: state.totalScores || {},
        scoreHistory: state.scoreHistory || {},

        roomRevision: room.revision || 0,
        revision: state.revision || 0,

        consistent:
          room.roundNumber === state.roundNumber &&
          room.phase === state.phase &&
          (room.revision || 0) ===
            (state.revision || 0)
      };

    } catch (error) {
      normalizeError(error);
    }
  }
);

// --------------------------------------------------
// DEAL CARD ROUND — ROUNDS 1 TO 13
// --------------------------------------------------


// --------------------------------------------------
// DEAL CARD ROUND — TRANSACTIONAL AND RECOVERABLE
// --------------------------------------------------

exports.dealCardRound = onCall(
  { region: REGION },
  async (request) => {
    try {
      const uid = requireUser(request);
      const code = validateCode(request.data?.code);

      const requestedRound = validateRoundNumber(
        request.data?.roundNumber
      );

      const roomSnapshot = await db
        .ref(`cardRooms/${code}`)
        .get();

      const room = roomSnapshot.val();

      if (!room) {
        throw new HttpsError(
          "not-found",
          "Room not found."
        );
      }

      if (room.hostId !== uid) {
        throw new HttpsError(
          "permission-denied",
          "Only the host can deal cards."
        );
      }

      if (room.status === "finished") {
        throw new HttpsError(
          "failed-precondition",
          "The game is already complete."
        );
      }

      // The old dealing mechanism is no longer used.
      if (room.status === "dealing") {
        throw new HttpsError(
          "failed-precondition",
          "This room uses an older interrupted deal. Start a new room."
        );
      }

      if (
        room.status !== "ready" &&
        room.status !== "playing"
      ) {
        throw new HttpsError(
          "failed-precondition",
          "The room is not ready for dealing."
        );
      }

      const order = room.playerOrder;

      if (
        !Array.isArray(order) ||
        order.length !== MAX_PLAYERS ||
        new Set(order).size !== MAX_PLAYERS ||
        order.some(id => !room.players?.[id])
      ) {
        throw new HttpsError(
          "failed-precondition",
          "A valid four-player order is required."
        );
      }

      const publicRound = room.roundNumber || 0;

      if (
        requestedRound < publicRound ||
        requestedRound > publicRound + 1
      ) {
        throw new HttpsError(
          "failed-precondition",
          "The requested round is no longer valid."
        );
      }

      const stateRef = db.ref(
        `cardGameState/${code}`
      );

      const roundPlayerOrder = getRoundPlayerOrder(
        order,
        requestedRound
      );

      const startingPlayerId =
        roundPlayerOrder[0];

      // Generate the deck outside the transaction.
      // Firebase may execute the transaction callback
      // multiple times.
      const deck = shuffleDeck();

      const hands = {};

      for (const playerUid of order) {
        hands[playerUid] = [];
      }

      let deckIndex = 0;

      for (
        let cardNumber = 0;
        cardNumber < requestedRound;
        cardNumber++
      ) {
        for (const playerUid of roundPlayerOrder) {
          hands[playerUid].push(
            deck[deckIndex++]
          );
        }
      }

      const now = Date.now();

      let rejection = null;

      // The authoritative transaction decides whether
      // to create a round or recover an existing round.
      const result = await stateRef.transaction(
        state => {
          rejection = null;

          try {
            let totalScores = {};
            let scoreHistory = {};
            let previousRevision = -1;
            if (state === null) {

              // Only Round 1 can initialize game state.
              if (
                requestedRound !== 1 ||
                room.status !== "ready" ||
                publicRound !== 0
              ) {
                // Returning null allows Firebase to retry
                // if the initial local state was missing.
                return null;
              }

              for (const playerUid of order) {
                totalScores[playerUid] = 0;
              }

            } else {

              // Ensure the seating order is unchanged.
              if (
                JSON.stringify(state.playerOrder) !==
                JSON.stringify(order)
              ) {
                throw new HttpsError(
                  "failed-precondition",
                  "The player order has changed."
                );
              }

              if (state.phase === "game-complete") {
                throw new HttpsError(
                  "failed-precondition",
                  "All 13 rounds are complete."
                );
              }

              // Idempotent retry.
              // Return the existing round without
              // generating or replacing its cards.
              if (
                state.roundNumber === requestedRound
              ) {
                return state;
              }

              // Reject old or skipped rounds.
              if (
                requestedRound !==
                state.roundNumber + 1
              ) {
                throw new HttpsError(
                  "failed-precondition",
                  "The requested round is no longer valid."
                );
              }

              if (
                state.phase !== "round-complete"
              ) {
                throw new HttpsError(
                  "failed-precondition",
                  "The previous round is not complete."
                );
              }

              if (
                (state.trickCelebrationEndsAt || 0) > Date.now()
              ) {
                throw new HttpsError(
                  "failed-precondition",
                  "The final trick celebration is in progress. Please wait."
                );
              }

              // The previous round must be published
              // before creating another round.
              if (
                publicRound !== state.roundNumber ||
                room.phase !== "round-complete" ||
                (room.revision || 0) !==
                  (state.revision || 0)
              ) {
                throw new HttpsError(
                  "failed-precondition",
                  "The previous round is still synchronizing."
                );
              }

              const remainingCards = order.reduce(
                (sum, playerUid) =>
                  sum +
                  (state.hands?.[playerUid] || [])
                    .length,
                0
              );

              if (remainingCards !== 0) {
                throw new HttpsError(
                  "failed-precondition",
                  "The previous round has unplayed cards."
                );
              }

              totalScores = { ...(state.totalScores || {}) };
              scoreHistory = { ...(state.scoreHistory || {}) };
              previousRevision = state.revision || 0;
            }

            // Create the next authoritative round.
            return {
              roundNumber: requestedRound,

              phase: "predicting",

              playerOrder: order,
              roundPlayerOrder,

              startingPlayerId,
              currentPlayerId: startingPlayerId,

              hands,

              predictions: {},
              playedCards: {},

              trickNumber: 1,

              currentTrick: {
                trickNumber: 1,
                plays: []
              },

              lastTrick: null,
              trickCelebrationEndsAt: 0,
              completedTricks: [],

              tricksWon: {},
              roundScores: {},
              scoreHistory,
              totalScores,

              revision: previousRevision + 1,

              updatedAt: now
            };

          } catch (error) {
            rejection = error;
            return undefined;
          }
        },
        undefined,
        false
      );

      if (!result.committed) {
        if (rejection) {
          throw rejection;
        }

        throw new HttpsError(
          "aborted",
          "Unable to deal the round. Please retry."
        );
      }

      const state = result.snapshot.val();

      if (!state) {
        throw new HttpsError(
          "failed-precondition",
          "Authoritative game state is unavailable."
        );
      }

      if (
        state.roundNumber !== requestedRound
      ) {
        throw new HttpsError(
          "failed-precondition",
          "The round has changed."
        );
      }

      // Synchronize the committed state, not the
      // locally generated candidate hands.
      await syncGameProjections(code, state);

      return {
        code,

        roundNumber: state.roundNumber,

        phase: state.phase,

        currentPlayerId:
          state.currentPlayerId || null,

        revision: state.revision
      };

    } catch (error) {
      normalizeError(error);
    }
  }
);

// --------------------------------------------------
// SYNCHRONIZE PRIVATE PLAYER HAND
// --------------------------------------------------


async function syncPrivateHand(code, state, uid) {
  if (!state.playerOrder?.includes(uid)) {
    throw new HttpsError(
      "failed-precondition",
      "Invalid private hand owner."
    );
  }

  const handRef = db.ref(
    `cardPrivateHands/${code}/${uid}`
  );

  const cards = state.hands?.[uid] || [];

  const revision = state.revision || 0;

  const result = await handRef.transaction(
    currentHand => {

      if (currentHand) {

        // Never overwrite a newer round.
        if (
          currentHand.roundNumber >
          state.roundNumber
        ) {
          return currentHand;
        }

        // Never overwrite a newer revision.
        if (
          currentHand.roundNumber ===
            state.roundNumber &&
          (currentHand.revision || 0) > revision
        ) {
          return currentHand;
        }
      }

      return {
        roundNumber: state.roundNumber,

        cards,

        cardCount: cards.length,

        revision
      };
    },
    undefined,
    false
  );

  if (
    !result.committed ||
    !result.snapshot.exists()
  ) {
    throw new HttpsError(
      "aborted",
      "Unable to synchronize private hand."
    );
  }
}

// --------------------------------------------------
// SYNCHRONIZE PUBLIC ROOM
// --------------------------------------------------



async function syncPublicRoom(code, state) {
  const roomRef = db.ref(
    `cardRooms/${code}`
  );

  const result = await roomRef.transaction(
    room => {

      if (room === null) {
        return null;
      }

      const roomRound =
        room.roundNumber || 0;

      const stateRound =
        state.roundNumber;

      const roomRevision =
        room.revision || 0;

      const stateRevision =
        state.revision || 0;

      // Ignore older round projections.
      if (roomRound > stateRound) {
        return room;
      }

      // Ignore older revisions within the same round.
      if (
        roomRound === stateRound &&
        roomRevision > stateRevision
      ) {
        return room;
      }

      // Never skip an unpublished round.
      if (stateRound > roomRound + 1) {
        return undefined;
      }

      if (
        JSON.stringify(room.playerOrder) !==
        JSON.stringify(state.playerOrder)
      ) {
        return undefined;
      }

      // Protect the lobby and legacy dealing states.
      if (
        room.status === "waiting" ||
        room.status === "dealing"
      ) {
        return undefined;
      }

      // Never reopen a finished game.
      if (
        room.status === "finished" &&
        state.phase !== "game-complete"
      ) {
        return room;
      }

      // Validate a transition to a new round.
      if (stateRound > roomRound) {

        const firstRound =
          roomRound === 0 &&
          room.status === "ready";

        const nextRound =
          roomRound >= 1 &&
          room.status === "playing" &&
          room.phase === "round-complete";

        if (!firstRound && !nextRound) {
          return undefined;
        }
      }

      const players = {
        ...room.players
      };

      for (const playerUid of state.playerOrder) {

        if (!players[playerUid]) {
          return undefined;
        }

        if (
          Number.isInteger(
            state.totalScores?.[playerUid]
          )
        ) {
          players[playerUid] = {
            ...players[playerUid],

            totalScore:
              state.totalScores[playerUid]
          };
        }
      }

      return {
        ...room,

        status:
          state.phase === "game-complete"
            ? "finished"
            : "playing",

        phase: state.phase,

        roundNumber: stateRound,

        players,

        roundPlayerOrder:
          state.roundPlayerOrder ||
          getRoundPlayerOrder(
            state.playerOrder,
            stateRound
          ),

        startingPlayerId:
          state.startingPlayerId,

        currentPlayerId:
          state.currentPlayerId || null,

        trickNumber:
          state.trickNumber || 1,

        predictions:
          state.predictions || null,

        tricksWon:
          state.tricksWon || null,

        currentTrick:
          state.currentTrick || null,

        lastTrick:
          state.lastTrick || null,

        trickCelebrationEndsAt:
          state.trickCelebrationEndsAt || 0,

        roundScores:
          state.roundScores || null,

        scoreHistory:
          state.scoreHistory || null,

        winnerIds:
          state.winnerIds || null,

        highestScore:
          state.highestScore ?? null,

        finishedAt:
          state.finishedAt || null,

        // Remove obsolete dealing metadata.
        dealToken: null,
        dealStartedAt: null,

        revision: stateRevision,

        updatedAt: Date.now()
      };
    },
    undefined,
    false
  );

  if (
    !result.committed ||
    !result.snapshot.exists()
  ) {
    throw new HttpsError(
      "aborted",
      "Unable to synchronize public room."
    );
  }
}


// --------------------------------------------------
// SYNCHRONIZE ALL GAME PROJECTIONS
// --------------------------------------------------

async function syncGameProjections(code, state) {

  const order = state.playerOrder || [];

  if (
    order.length !== MAX_PLAYERS ||
    new Set(order).size !== MAX_PLAYERS
  ) {
    throw new HttpsError(
      "failed-precondition",
      "Invalid player order."
    );
  }

  // Synchronize all four private hands in parallel.
  await Promise.all(
    order.map(
      uid => syncPrivateHand(code, state, uid)
    )
  );

  // Publish the public room after private hands
  // have been synchronized.
  await syncPublicRoom(code, state);
}


// --------------------------------------------------
// SUBMIT CARD PREDICTION
// --------------------------------------------------


// --------------------------------------------------
// SHARED PREDICTION ENGINE
// --------------------------------------------------


async function executeCardPrediction(
  code,
  uid,
  prediction,
  expectedRound,
  expectedRevision = null
) {
  validateRoundNumber(expectedRound);
  validatePrediction(prediction, expectedRound);

  const initialState =
    await getAuthoritativeGameState(code);

  if (!initialState.playerOrder?.includes(uid)) {
    throw new HttpsError(
      "permission-denied",
      "You are not a player in this room."
    );
  }

  if (initialState.roundNumber !== expectedRound) {
    throw new HttpsError(
      "failed-precondition",
      "The round has changed. Refresh your game state."
    );
  }

  const state = await updateGameState(
    code,
    state => {

      // Milestone 6.2: Protect against stale bot tasks.
      if (
        expectedRevision !== null &&
        (state.revision || 0) !== expectedRevision
      ) {
        throw new HttpsError(
          "aborted",
          "The game revision has changed."
        );
      }

      const seatingOrder =
        state.playerOrder || [];

      if (
        seatingOrder.length !== MAX_PLAYERS ||
        new Set(seatingOrder).size !== MAX_PLAYERS ||
        !seatingOrder.includes(uid)
      ) {
        throw new HttpsError(
          "permission-denied",
          "Invalid player."
        );
      }

      if (state.roundNumber !== expectedRound) {
        throw new HttpsError(
          "failed-precondition",
          "The round has changed."
        );
      }

      validatePrediction(
        prediction,
        state.roundNumber
      );

      const order = getRoundPlayerOrder(
        seatingOrder,
        state.roundNumber
      );

      if (order[0] !== state.startingPlayerId) {
        throw new HttpsError(
          "failed-precondition",
          "Invalid starting player."
        );
      }

      state.roundPlayerOrder = order;

      state.predictions =
        state.predictions || {};

      // Allow safe retries of accepted predictions.
      if (
        Object.prototype.hasOwnProperty.call(
          state.predictions,
          uid
        )
      ) {
        if (state.predictions[uid] === prediction) {
          return state;
        }

        throw new HttpsError(
          "failed-precondition",
          "You have already submitted a prediction."
        );
      }

      if (state.phase !== "predicting") {
        throw new HttpsError(
          "failed-precondition",
          "Prediction phase is complete."
        );
      }

      if (state.currentPlayerId !== uid) {
        throw new HttpsError(
          "failed-precondition",
          "It is not your turn."
        );
      }

      const index = order.indexOf(uid);

      if (index < 0) {
        throw new HttpsError(
          "permission-denied",
          "Invalid prediction order."
        );
      }

      // Ensure all previous players have predicted.
      let previousTotal = 0;

      for (let i = 0; i < index; i++) {
        const previous =
          state.predictions[order[i]];

        if (!Number.isInteger(previous)) {
          throw new HttpsError(
            "failed-precondition",
            "Previous predictions are incomplete."
          );
        }

        previousTotal += previous;
      }

      const isLastBidder =
        index === MAX_PLAYERS - 1;

      // Total predictions cannot equal round number.
      if (
        isLastBidder &&
        previousTotal + prediction ===
          state.roundNumber
      ) {
        throw new HttpsError(
          "failed-precondition",
          "Total predictions cannot equal the round number."
        );
      }

      state.predictions[uid] = prediction;

      if (!isLastBidder) {

        state.currentPlayerId =
          order[index + 1];

      } else {

        state.phase = "playing";

        state.currentPlayerId =
          state.startingPlayerId;

        state.trickNumber = 1;
      }

      state.revision =
        (state.revision || 0) + 1;

      state.updatedAt = Date.now();

      return state;
    }
  );

  await syncGameProjections(code, state);

  return {
    code,
    roundNumber: state.roundNumber,
    prediction,
    phase: state.phase,

    currentPlayerId:
      state.currentPlayerId || null,

    revision: state.revision
  };
}


// --------------------------------------------------
// HUMAN PLAYER PREDICTION
// --------------------------------------------------

exports.submitCardPrediction = onCall(
  { region: REGION },
  async (request) => {
    try {

      const uid = requireUser(request);

      const code = validateCode(
        request.data?.code
      );

      const prediction =
        request.data?.prediction;

      const expectedRound = validateRoundNumber(
        request.data?.roundNumber
      );

      return await executeCardPrediction(
        code,
        uid,
        prediction,
        expectedRound
      );

    } catch (error) {
      normalizeError(error);
    }
  }
);


// --------------------------------------------------
// SHARED CARD PLAYING ENGINE
// --------------------------------------------------

async function executeCardPlay(
  code,
  uid,
  requestedCard,
  expectedRound,
  expectedRevision = null
) {
  validateRoundNumber(expectedRound);

  if (!isValidCard(requestedCard)) {
    throw new HttpsError(
      "invalid-argument",
      "Invalid card."
    );
  }

  const card = {
    suit: requestedCard.suit,
    rank: requestedCard.rank
  };

  const selectedCardId = cardId(card);

  const initialState =
    await getAuthoritativeGameState(code);

  if (!initialState.playerOrder?.includes(uid)) {
    throw new HttpsError(
      "permission-denied",
      "You are not a player in this room."
    );
  }

  if (initialState.roundNumber !== expectedRound) {
    throw new HttpsError(
      "failed-precondition",
      "The round has changed."
    );
  }

  const state = await updateGameState(
    code,
    state => {

      // Milestone 6.2: Reject stale bot actions.
      if (
        expectedRevision !== null &&
        (state.revision || 0) !== expectedRevision
      ) {
        throw new HttpsError(
          "aborted",
          "The game revision has changed."
        );
      }

      const order = state.playerOrder || [];

      if (
        order.length !== MAX_PLAYERS ||
        new Set(order).size !== MAX_PLAYERS ||
        !order.includes(uid)
      ) {
        throw new HttpsError(
          "permission-denied",
          "Invalid player."
        );
      }

      if (state.roundNumber !== expectedRound) {
        throw new HttpsError(
          "failed-precondition",
          "The round has changed."
        );
      }

      validateRoundNumber(state.roundNumber);

      state.playedCards =
        state.playedCards || {};

      const previousPlays =
        state.playedCards[uid] || [];

      // Idempotent retry of an accepted card play.
      if (
        previousPlays.some(
          c => cardId(c) === selectedCardId
        )
      ) {
        return state;
      }

      // Preserve the four-second trick celebration.
      if (
        (state.trickCelebrationEndsAt || 0) >
        Date.now()
      ) {
        throw new HttpsError(
          "failed-precondition",
          "Trick celebration is in progress. Please wait."
        );
      }

      if (state.phase !== "playing") {
        throw new HttpsError(
          "failed-precondition",
          "The game is not in the playing phase."
        );
      }

      if (state.currentPlayerId !== uid) {
        throw new HttpsError(
          "failed-precondition",
          "It is not your turn."
        );
      }

      const hand = state.hands?.[uid] || [];

      const cardIndex = hand.findIndex(
        c => cardId(c) === selectedCardId
      );

      if (cardIndex < 0) {
        throw new HttpsError(
          "failed-precondition",
          "Card is not in your hand."
        );
      }

      const plays =
        state.currentTrick?.plays || [];

      const completedTricks =
        state.completedTricks || [];

      const trickNumber =
        state.trickNumber || 1;

      if (
        trickNumber < 1 ||
        trickNumber > state.roundNumber ||
        trickNumber !== completedTricks.length + 1
      ) {
        throw new HttpsError(
          "failed-precondition",
          "Invalid trick state."
        );
      }

      if (
        plays.length >= MAX_PLAYERS ||
        plays.some(play => play.uid === uid)
      ) {
        throw new HttpsError(
          "failed-precondition",
          "You have already played in this trick."
        );
      }

      // Enforce the follow-suit rule.
      if (plays.length > 0) {

        const leadSuit = plays[0].card.suit;

        const hasLeadSuit = hand.some(
          c => c.suit === leadSuit
        );

        if (
          hasLeadSuit &&
          card.suit !== leadSuit
        ) {
          throw new HttpsError(
            "failed-precondition",
            "You must follow the lead suit."
          );
        }
      }

      // Remove the selected card from the hand.
      state.hands[uid] = hand.filter(
        c => cardId(c) !== selectedCardId
      );

      // Record played cards for duplicate protection.
      state.playedCards[uid] = [
        ...previousPlays,
        card
      ];

      const updatedPlays = [
        ...plays,
        {
          uid,
          card
        }
      ];

      state.trickNumber = trickNumber;

      state.currentTrick = {
        trickNumber,
        plays: updatedPlays
      };

      // ------------------------------------------
      // TRICK IS STILL IN PROGRESS
      // ------------------------------------------

      if (updatedPlays.length < MAX_PLAYERS) {

        const index = order.indexOf(uid);

        state.currentPlayerId =
          order[(index + 1) % MAX_PLAYERS];

      } else {

        // ----------------------------------------
        // ALL FOUR PLAYERS HAVE PLAYED
        // ----------------------------------------

        const winnerUid =
          determineTrickWinner(updatedPlays);

        state.tricksWon =
          state.tricksWon || {};

        state.tricksWon[winnerUid] =
          (state.tricksWon[winnerUid] || 0) + 1;

        const completedTrick = {
          trickNumber,
          plays: updatedPlays,
          winnerUid
        };

        state.lastTrick = completedTrick;

        state.trickCelebrationEndsAt =
          Date.now() +
          TRICK_CELEBRATION_DURATION_MS;

        state.completedTricks = [
          ...completedTricks,
          completedTrick
        ];

        state.currentTrick = null;

        const roundComplete =
          state.completedTricks.length ===
          state.roundNumber;

        // ----------------------------------------
        // ROUND COMPLETE
        // ----------------------------------------

        if (roundComplete) {

          const remainingCards = order.reduce(
            (sum, playerUid) =>
              sum +
              (state.hands?.[playerUid] || [])
                .length,
            0
          );

          if (remainingCards !== 0) {
            throw new HttpsError(
              "failed-precondition",
              "Round completed with unplayed cards."
            );
          }

          state.phase = "round-complete";
          state.currentPlayerId = null;

          state.roundScores = {};

          state.totalScores =
            state.totalScores || {};

          // Calculate round scores.
          for (const playerUid of order) {

            const prediction =
              state.predictions?.[playerUid];

            const tricksWon =
              state.tricksWon[playerUid] || 0;

            if (!Number.isInteger(prediction)) {
              throw new HttpsError(
                "failed-precondition",
                "Player prediction is missing."
              );
            }

            const score =
              prediction === tricksWon
                ? 11 * prediction + 10
                : 0;

            state.roundScores[playerUid] =
              score;

            state.totalScores[playerUid] =
              (state.totalScores[playerUid] || 0) +
              score;
          }

          // Preserve the 13-round scorecard.
          state.scoreHistory =
            state.scoreHistory || {};

          state.scoreHistory[
            String(state.roundNumber)
          ] = {
            ...state.roundScores
          };

          // --------------------------------------
          // FINAL GAME COMPLETION
          // --------------------------------------

          if (state.roundNumber === MAX_ROUNDS) {

            const result = determineGameWinners(
              order,
              state.totalScores
            );

            state.phase = "game-complete";
            state.currentPlayerId = null;

            state.winnerIds =
              result.winnerIds;

            state.highestScore =
              result.highestScore;

            state.finishedAt = Date.now();
          }

        } else {

          // Start the next trick.
          state.trickNumber =
            trickNumber + 1;

          // Previous trick winner leads.
          state.currentPlayerId = winnerUid;
        }
      }

      // Increment authoritative state revision.
      state.revision =
        (state.revision || 0) + 1;

      state.updatedAt = Date.now();

      return state;
    }
  );

  // Synchronize private hands and public room.
  await syncGameProjections(code, state);

  return {
    code,
    card,

    roundNumber: state.roundNumber,
    phase: state.phase,

    trickNumber:
      state.trickNumber || 1,

    currentPlayerId:
      state.currentPlayerId || null,

    currentTrick:
      state.currentTrick || null,

    lastTrick:
      state.lastTrick || null,

    tricksWon:
      state.tricksWon || {},

    roundScores:
      state.roundScores || {},

    scoreHistory:
      state.scoreHistory || {},

    trickCelebrationEndsAt:
      state.trickCelebrationEndsAt || 0,

    totalScores:
      state.totalScores || {},

    gameComplete:
      state.phase === "game-complete",

    winnerIds:
      state.winnerIds || [],

    highestScore:
      state.highestScore ?? null,

    finishedAt:
      state.finishedAt || null,

    completedTrickCount:
      (state.completedTricks || []).length,

    revision: state.revision
  };
}


// --------------------------------------------------
// HUMAN PLAYER CARD PLAY
// --------------------------------------------------

exports.playCard = onCall(
  { region: REGION },
  async (request) => {
    try {

      const uid = requireUser(request);

      const code = validateCode(
        request.data?.code
      );

      const requestedCard =
        request.data?.card;

      const expectedRound = validateRoundNumber(
        request.data?.roundNumber
      );

      return await executeCardPlay(
        code,
        uid,
        requestedCard,
        expectedRound
      );

    } catch (error) {
      normalizeError(error);
    }
  }
);

exports.recoverCardGameState = onCall(
  { region: REGION },
  async (request) => {
    try {
      const uid = requireUser(request);
      const code = validateCode(request.data?.code);

      const roomSnapshot = await db
        .ref(`cardRooms/${code}`)
        .get();

      const room = roomSnapshot.val();

      if (!room) {
        throw new HttpsError(
          "not-found",
          "Room not found."
        );
      }

      if (!room.players?.[uid]) {
        throw new HttpsError(
          "permission-denied",
          "You are not a member of this room."
        );
      }

      const state =
        await getAuthoritativeGameState(code);

      if (!state.playerOrder?.includes(uid)) {
        throw new HttpsError(
          "permission-denied",
          "You are not a player in this game."
        );
      }

      // Repair projections using the authoritative
      // game state. Never generate new cards.
      await syncGameProjections(code, state);

      return {
        code,

        recovered: true,

        roundNumber: state.roundNumber,

        phase: state.phase,

        currentPlayerId:
          state.currentPlayerId || null,

        revision: state.revision || 0
      };

    } catch (error) {
      normalizeError(error);
    }
  }
);

/* ========================================
   MILESTONE 6 - BOT PLAYER MANAGEMENT
   ======================================== */
/* ========================================
   MILESTONE 6 - BOT PLAYER MANAGEMENT
   ======================================== */

   const BOT_DIFFICULTIES = [
    "easy",
    "medium",
    "hard"
  ];
  
  // --------------------------------------------------
  // ADD BOTS TO EMPTY SEATS
  // --------------------------------------------------
  
  exports.addCardBots = onCall(
    { region: REGION },
    async (request) => {
      try {
  
        const uid = requireUser(request);
  
        const code = validateCode(
          request.data?.code
        );
  
        const difficulty =
          request.data?.difficulty ?? "medium";
  
        if (!BOT_DIFFICULTIES.includes(difficulty)) {
          throw new HttpsError(
            "invalid-argument",
            "Invalid bot difficulty."
          );
        }
  
        const ref = db.ref(`cardRooms/${code}`);
  
        const now = Date.now();
  
        // Validate the room before the transaction.
        const snapshot = await ref.get();
        const initialRoom = snapshot.val();
  
        if (!initialRoom) {
          throw new HttpsError(
            "not-found",
            "Room not found."
          );
        }
  
        if (initialRoom.hostId !== uid) {
          throw new HttpsError(
            "permission-denied",
            "Only the host can add bots."
          );
        }
  
        if (initialRoom.status !== "waiting") {
          throw new HttpsError(
            "failed-precondition",
            "Bots can only be added before the game starts."
          );
        }
  
        const result = await ref.transaction(
          room => {
  
            if (room === null) {
              return null;
            }
  
            // Revalidate ownership and status.
            if (
              room.hostId !== uid ||
              room.status !== "waiting"
            ) {
              return undefined;
            }
  
            const players = {
              ...(room.players || {})
            };
  
            const playerCount =
              Object.keys(players).length;
  
            if (
              playerCount < 1 ||
              playerCount > MAX_PLAYERS
            ) {
              return undefined;
            }
  
            const emptySeats =
              MAX_PLAYERS - playerCount;
  
            // Room is already full.
            if (emptySeats === 0) {
              return room;
            }
  
            let added = 0;
  
            for (
              let index = 1;
              index <= MAX_PLAYERS &&
              added < emptySeats;
              index++
            ) {
  
              const botId =
                `bot_${code}_${index}`;
  
              // Avoid duplicate bot IDs.
              if (players[botId]) {
                continue;
              }
  
              players[botId] = {
                uid: botId,
                name: `Bot ${index}`,
                joinedAt: now + index,
                totalScore: 0,
  
                isBot: true,
                botDifficulty: difficulty
              };
  
              added++;
            }
  
            // Ensure all empty seats were filled.
            if (
              Object.keys(players).length !==
              MAX_PLAYERS
            ) {
              return undefined;
            }
  
            return {
              ...room,
              players,
              updatedAt: now
            };
          },
          undefined,
          false
        );
  
        if (
          !result.committed ||
          !result.snapshot.exists()
        ) {
          throw new HttpsError(
            "aborted",
            "Unable to add bots. The room may have changed."
          );
        }
  
        const room = result.snapshot.val();
  
        const players = Object.values(
          room.players || {}
        );
  
        const botCount = players.filter(
          player => player.isBot === true
        ).length;
  
        const humanCount =
          players.length - botCount;
  
        return {
          code,
          roomCode: code,
          playerCount: players.length,
          humanCount,
          botCount
        };
  
      } catch (error) {
        normalizeError(error);
      }
    }
  );
  
  
  // --------------------------------------------------
  // REMOVE ALL BOTS FROM THE LOBBY
  // --------------------------------------------------
  
  exports.removeCardBots = onCall(
    { region: REGION },
    async (request) => {
      try {
  
        const uid = requireUser(request);
  
        const code = validateCode(
          request.data?.code
        );
  
        const ref = db.ref(`cardRooms/${code}`);
  
        const now = Date.now();
  
        const snapshot = await ref.get();
        const initialRoom = snapshot.val();
  
        if (!initialRoom) {
          throw new HttpsError(
            "not-found",
            "Room not found."
          );
        }
  
        if (initialRoom.hostId !== uid) {
          throw new HttpsError(
            "permission-denied",
            "Only the host can remove bots."
          );
        }
  
        if (initialRoom.status !== "waiting") {
          throw new HttpsError(
            "failed-precondition",
            "Bots can only be removed before the game starts."
          );
        }
  
        const result = await ref.transaction(
          room => {
  
            if (room === null) {
              return null;
            }
  
            if (
              room.hostId !== uid ||
              room.status !== "waiting"
            ) {
              return undefined;
            }
  
            const players = {
              ...(room.players || {})
            };
  
            // Remove bots without affecting humans.
            for (
              const playerId of Object.keys(players)
            ) {
  
              if (
                players[playerId].isBot === true
              ) {
                delete players[playerId];
              }
            }
  
            // The host must still exist.
            if (!players[uid]) {
              return undefined;
            }
  
            return {
              ...room,
              players,
              updatedAt: now
            };
          },
          undefined,
          false
        );
  
        if (
          !result.committed ||
          !result.snapshot.exists()
        ) {
          throw new HttpsError(
            "aborted",
            "Unable to remove bots. The room may have changed."
          );
        }
  
        const room = result.snapshot.val();
  
        const players = Object.values(
          room.players || {}
        );
  
        return {
          code,
          roomCode: code,
          playerCount: players.length,
          humanCount: players.length,
          botCount: 0
        };
  
      } catch (error) {
        normalizeError(error);
      }
    }
  );
  
  /* ========================================
     END OF MILESTONE 6 - BOT PLAYER MANAGEMENT
     ======================================== */


/* ========================================
   MILESTONE 6.2 - BOT TURN ENGINE
   ======================================== */

const BOT_THINKING_DELAY_MS = 1500;

// A bot turn is considered stalled after 90 seconds.
const BOT_STALLED_TURN_THRESHOLD_MS = 90 * 1000;

// Recovery runs once every minute.
const BOT_RECOVERY_INTERVAL_MS = 60 * 1000;

// Limit concurrent recovery operations.
const BOT_RECOVERY_BATCH_SIZE = 10;


// --------------------------------------------------
// IDENTIFY THE CURRENT BOT TURN
// --------------------------------------------------

function getBotTurnContext(room, state) {

  if (!room || !state) {
    return null;
  }

  if (room.status !== "playing") {
    return null;
  }

  if (
    state.phase !== "predicting" &&
    state.phase !== "playing"
  ) {
    return null;
  }

  // Wait until public and authoritative
  // game states are synchronized.
  if (
    room.roundNumber !== state.roundNumber ||
    room.phase !== state.phase ||
    room.currentPlayerId !== state.currentPlayerId ||
    (room.revision || 0) !== (state.revision || 0)
  ) {
    return null;
  }

  const uid = state.currentPlayerId;

  if (!uid) {
    return null;
  }

  const player = room.players?.[uid];

  if (!player || player.isBot !== true) {
    return null;
  }

  if (!state.playerOrder?.includes(uid)) {
    return null;
  }

  const now = Date.now();

  const celebrationEndsAt =
    state.trickCelebrationEndsAt || 0;

  // Preserve trick celebration and bot thinking time.
  const executeAfter =
    Math.max(now, celebrationEndsAt) +
    BOT_THINKING_DELAY_MS;

  return {
    code: room.code,
    uid,
    gameCreatedAt: room.createdAt,
    difficulty:
      player.botDifficulty || "medium",

    phase: state.phase,

    roundNumber: state.roundNumber,

    trickNumber:
      state.trickNumber || 1,

    revision:
      state.revision || 0,

    executeAfter
  };
}

/* ========================================
   END OF MILESTONE 6.2 - PART A
   ======================================== */


/* ========================================
   MILESTONE 6.2.B - BOT TASK SCHEDULER
   ======================================== */

   const BOT_TASK_FUNCTION_NAME =
   "executeCardBotTurn";
 
 
 // --------------------------------------------------
 // ENQUEUE BOT TURN
 // --------------------------------------------------


// --------------------------------------------------
// GENERATE UNIQUE BOT TASK ID
// --------------------------------------------------

function getCardBotTaskId(
  context,
  recoveryGeneration = 0
) {

  const identity = [
    context.code,
    context.gameCreatedAt,
    context.uid,
    context.roundNumber,
    context.phase,
    context.trickNumber,
    context.revision,
    recoveryGeneration
  ].join(":");

  const hash = crypto
    .createHash("sha256")
    .update(identity)
    .digest("hex");

  return `card-bot-${hash}`;
}


// --------------------------------------------------
// ENQUEUE BOT TURN WITH DEDUPLICATION
// --------------------------------------------------

async function enqueueCardBotTurn(
  context,
  recoveryGeneration = 0
) {

  if (!context) {
    return false;
  }

  if (!Number.isFinite(context.gameCreatedAt)) {
    throw new Error("Invalid bot game identity.");
  }

  const queue = getFunctions().taskQueue(
    `locations/${REGION}/functions/${BOT_TASK_FUNCTION_NAME}`
  );

  const taskId = getCardBotTaskId(
    context,
    recoveryGeneration
  );

  const delayMs = Math.max(
    0,
    context.executeAfter - Date.now()
  );

  const scheduleDelaySeconds = Math.ceil(
    delayMs / 1000
  );

  const payload = {

    code: context.code,

    gameCreatedAt:
      context.gameCreatedAt,

    uid: context.uid,

    phase: context.phase,

    roundNumber: context.roundNumber,

    trickNumber: context.trickNumber,

    revision: context.revision,

    executeAfter: context.executeAfter,

    recoveryGeneration
  };

  try {

    await queue.enqueue(
      payload,
      {
        id: taskId,

        scheduleDelaySeconds,

        dispatchDeadlineSeconds: 60
      }
    );

    console.info("Card bot turn scheduled", {
      code: context.code,
      uid: context.uid,
      revision: context.revision,
      phase: context.phase,
      taskId,
      recoveryGeneration,
      scheduleDelaySeconds
    });

    return true;

  } catch (error) {

    // Cloud Tasks already contains or remembers
    // a task with this deterministic ID.
    if (
      error.code === "functions/task-already-exists"
    ) {

      console.info("Duplicate bot task ignored", {
        code: context.code,
        revision: context.revision,
        taskId
      });

      return false;
    }

    // Other failures must propagate so Firebase
    // can retry the database trigger or watchdog.
    console.error("Unable to schedule bot task", {
      code: context.code,
      revision: context.revision,
      taskId,
      errorCode: error.code || "unknown"
    });

    throw error;
  }
}
 
 
 // --------------------------------------------------
 // SCHEDULE BOT FROM CURRENT GAME STATE
 // --------------------------------------------------
 
 async function scheduleCurrentCardBotTurn(code) {
 
   const [roomSnapshot, stateSnapshot] =
     await Promise.all([
 
       db.ref(`cardRooms/${code}`).get(),
 
       db.ref(`cardGameState/${code}`).get()
 
     ]);
 
   const room = roomSnapshot.val();
   const state = stateSnapshot.val();
 
   const context = getBotTurnContext(
     room,
     state
   );
 
   if (!context) {
     return false;
   }
 
   return await enqueueCardBotTurn(context);
 }
 
 
 // --------------------------------------------------
 // DATABASE TRIGGER
 // --------------------------------------------------
 
 exports.scheduleCardBotTurn = onValueWritten(
  {
    ref: "/cardRooms/{code}",
    instance: "sudoku-praveen-default-rtdb",
    region: REGION,
    retry: true
  },
   async (event) => {
 
     const before = event.data.before.val();
     const after = event.data.after.val();
 
     // Ignore deleted rooms.
     if (!after) {
       return;
     }
 
     // Ignore lobby and completed games.
     if (after.status !== "playing") {
       return;
     }
 
     if (
       after.phase !== "predicting" &&
       after.phase !== "playing"
     ) {
       return;
     }
 
     const uid = after.currentPlayerId;
 
     if (!uid) {
       return;
     }
 
     // Human turns do not require Cloud Tasks.
     if (after.players?.[uid]?.isBot !== true) {
       return;
     }
 
     // Ignore unrelated public room updates.
     const sameTurn =
       before &&
       before.status === after.status &&
       before.roundNumber === after.roundNumber &&
       before.phase === after.phase &&
       before.currentPlayerId === after.currentPlayerId &&
       (before.revision || 0) ===
         (after.revision || 0);
 
     if (sameTurn) {
       return;
     }
 
     const code = event.params.code;
 
     await scheduleCurrentCardBotTurn(code);
   }
 );
 
 /* ========================================
    END OF BOT TASK SCHEDULER
    ======================================== */

    
/* ========================================
   MILESTONE 6.2 - BOT TASK WORKER
   ======================================== */

exports.executeCardBotTurn = onTaskDispatched(
  {
    region: REGION,

    timeoutSeconds: 60,

    retryConfig: {
      maxAttempts: 5,
      minBackoffSeconds: 2,
      maxBackoffSeconds: 30
    },

    rateLimits: {
      maxConcurrentDispatches: 20,
      maxDispatchesPerSecond: 10
    }
  },

  async (request) => {

    const data = request.data || {};

    const {
      code,
      gameCreatedAt,
      uid,
      phase,
      roundNumber,
      trickNumber,
      revision,
      executeAfter,
      recoveryGeneration = 0
    } = data;

    // ------------------------------------------
    // VALIDATE TASK PAYLOAD
    // ------------------------------------------

    
if (
  typeof code !== "string" ||
  !/^[A-HJ-NP-Z2-9]{6}$/.test(code) ||

  !Number.isFinite(gameCreatedAt) ||
  gameCreatedAt <= 0 ||

  typeof uid !== "string" ||
  uid.length === 0 ||

  !Number.isInteger(roundNumber) ||
  roundNumber < 1 ||
  roundNumber > MAX_ROUNDS ||

  !Number.isInteger(trickNumber) ||
  trickNumber < 1 ||
  trickNumber > roundNumber ||

  !Number.isInteger(revision) ||
  revision < 0 ||

  !Number.isFinite(executeAfter) ||

  !Number.isInteger(recoveryGeneration) ||
  recoveryGeneration < 0 ||

  (
    phase !== "predicting" &&
    phase !== "playing"
  )
) {

  console.warn("Invalid card bot task");

  return;
}

    // ------------------------------------------
    // READ CURRENT GAME STATE
    // ------------------------------------------

    const [roomSnapshot, stateSnapshot] =
      await Promise.all([

        db.ref(`cardRooms/${code}`).get(),

        db.ref(`cardGameState/${code}`).get()

      ]);

    const room = roomSnapshot.val();
    const state = stateSnapshot.val();

    if (!room || !state) {
      console.info("Bot task ignored: room unavailable");
      return;
    }

    // Prevent old tasks from affecting a reused room code.
    if (room.createdAt !== gameCreatedAt) {

      console.info("Bot task ignored: game identity changed", {
        code,
        gameCreatedAt,
        currentGameCreatedAt: room.createdAt
      });

      return;
    }

    // ------------------------------------------
    // VALIDATE CURRENT BOT TURN
    // ------------------------------------------


    // Recover a committed action whose projections
    // may not have been fully synchronized.
    if (
      state.roundNumber > roundNumber ||
      (
        state.roundNumber === roundNumber &&
        (state.revision || 0) > revision
      )
    ) {

      await syncGameProjections(code, state);

      console.info(
        "Superseded bot task: projections synchronized",
        {
          code,
          taskRevision: revision,
          currentRevision: state.revision || 0
        }
      );

      return;
    }

    const context = getBotTurnContext(
      room,
      state
    );

    if (!context) {
      console.info("Bot task ignored: no active bot turn");
      return;
    }

    // ------------------------------------------
    // REJECT DUPLICATE OR OUTDATED TASKS
    // ------------------------------------------

    if (
      context.uid !== uid ||
      context.phase !== phase ||
      context.roundNumber !== roundNumber ||
      context.trickNumber !== trickNumber ||
      context.revision !== revision
    ) {
      console.info("Stale bot task ignored", {
        code,
        uid,
        taskRevision: revision,
        currentRevision: context.revision
      });

      return;
    }

    // ------------------------------------------
    // RESPECT TRICK CELEBRATION
    // ------------------------------------------

    const notBefore = Math.max(
      executeAfter,
      state.trickCelebrationEndsAt || 0
    );

    if (notBefore > Date.now()) {

      console.info("Bot task dispatched too early", {
        code,
        uid,
        revision,
        notBefore,
        recoveryGeneration
      });
    
      // Allow Cloud Tasks to retry the existing task.
      // Do not enqueue another task with the same ID.
      throw new Error(
        "Bot turn execution deadline has not been reached."
      );
    }

    // ------------------------------------------
    // BOT TURN READY
    // ------------------------------------------

    console.info("Bot turn validated successfully", {
      code,
      uid,
      phase,
      roundNumber,
      trickNumber,
      revision,
      difficulty: context.difficulty
    });

    
// ------------------------------------------
// BUILD ISOLATED BOT DECISION CONTEXT
// ------------------------------------------

const bot = buildBotDecisionContext(
  state,
  context
);

try {

  // ----------------------------------------
  // AUTOMATIC BOT PREDICTION
  // ----------------------------------------

  if (phase === "predicting") {

    const prediction =
      chooseBotPrediction(bot);

    const result = await executeCardPrediction(
      code,
      uid,
      prediction,
      roundNumber,
      revision
    );

    console.info("Bot prediction completed", {
      code,
      uid,
      roundNumber,
      prediction,
      previousRevision: revision,
      newRevision: result.revision
    });

    return;
  }

  // ----------------------------------------
  // AUTOMATIC BOT CARD PLAY
  // ----------------------------------------

  if (phase === "playing") {

    const card = chooseBotCard(bot);

    const result = await executeCardPlay(
      code,
      uid,
      card,
      roundNumber,
      revision
    );

    console.info("Bot card play completed", {
      code,
      uid,
      roundNumber,
      trickNumber,
      previousRevision: revision,
      newRevision: result.revision
    });

    return;
  }

} catch (error) {

  // Re-read authoritative state to determine
  // whether another task already committed.
  const latestSnapshot = await db
    .ref(`cardGameState/${code}`)
    .get();

  const latestState = latestSnapshot.val();

  if (!latestState) {
    return;
  }

  if (
    latestState.roundNumber !== roundNumber ||
    (latestState.revision || 0) !== revision
  ) {

    // Another task may have committed but failed
    // while synchronizing public/private projections.
    // Repair projections before acknowledging.
    await syncGameProjections(
      code,
      latestState
    );

    console.info("Bot task superseded", {
      code,
      uid,
      taskRevision: revision,
      currentRevision:
        latestState.revision || 0
    });

    return;
  }

  // Unexpected failures should be retried
  // by Cloud Tasks.
  console.error("Bot execution failed", {
    code,
    uid,
    phase,
    roundNumber,
    revision,
    errorCode: error.code || "unknown"
  });

  throw error;
}

  }
);

/* ========================================
   END OF BOT TASK WORKER
   ======================================== */


/* ========================================
   MILESTONE 6.2.C - BOT DECISION ENGINE
   ======================================== */

// --------------------------------------------------
// BUILD ISOLATED BOT DECISION CONTEXT
// --------------------------------------------------

function buildBotDecisionContext(state, context) {

  const uid = context.uid;

  if (state.currentPlayerId !== uid) {
    throw new HttpsError(
      "failed-precondition",
      "It is not the bot's turn."
    );
  }

  // Only expose the bot's own hand.
  const hand = (
    state.hands?.[uid] || []
  ).map(card => ({
    suit: card.suit,
    rank: card.rank
  }));

  return {

    uid,

    difficulty: context.difficulty,

    roundNumber: state.roundNumber,

    phase: state.phase,

    revision: state.revision || 0,

    trickNumber: state.trickNumber || 1,

    playerOrder: [
      ...(state.playerOrder || [])
    ],

    roundPlayerOrder: [
      ...(
        state.roundPlayerOrder ||
        getRoundPlayerOrder(
          state.playerOrder,
          state.roundNumber
        )
      )
    ],

    startingPlayerId:
      state.startingPlayerId,

    hand,

    predictions: {
      ...(state.predictions || {})
    },

    tricksWon: {
      ...(state.tricksWon || {})
    },

    currentTrickPlays: (
      state.currentTrick?.plays || []
    ).map(play => ({
      uid: play.uid,
      card: {
        suit: play.card.suit,
        rank: play.card.rank
      }
    })),

    completedTricks: (
      state.completedTricks || []
    ).map(trick => ({
      trickNumber: trick.trickNumber,
      winnerUid: trick.winnerUid,

      plays: (trick.plays || []).map(play => ({
        uid: play.uid,
        card: {
          suit: play.card.suit,
          rank: play.card.rank
        }
      }))
    })),

    totalScores: {
      ...(state.totalScores || {})
    },

    myPrediction:
      state.predictions?.[uid] ?? null,

    myTricksWon:
      state.tricksWon?.[uid] || 0
  };
}


// --------------------------------------------------
// GET LEGAL BOT PREDICTIONS
// --------------------------------------------------

function getLegalBotPredictions(bot) {

  const order = bot.roundPlayerOrder;

  const index = order.indexOf(bot.uid);

  if (index < 0) {
    throw new HttpsError(
      "failed-precondition",
      "Invalid bot prediction order."
    );
  }

  let previousTotal = 0;

  for (let i = 0; i < index; i++) {

    const prediction =
      bot.predictions[order[i]];

    if (!Number.isInteger(prediction)) {
      throw new HttpsError(
        "failed-precondition",
        "Previous predictions are incomplete."
      );
    }

    previousTotal += prediction;
  }

  const isLastBidder =
    index === MAX_PLAYERS - 1;

  const legalPredictions = [];

  for (
    let prediction = 0;
    prediction <= bot.roundNumber;
    prediction++
  ) {

    // Last bidder cannot make total predictions
    // equal to the round number.
    if (
      isLastBidder &&
      previousTotal + prediction ===
        bot.roundNumber
    ) {
      continue;
    }

    legalPredictions.push(prediction);
  }

  return legalPredictions;
}


// --------------------------------------------------
// CHOOSE BOT PREDICTION
// BASELINE STRATEGY
// --------------------------------------------------

function chooseBotPrediction(bot) {

  const legalPredictions =
    getLegalBotPredictions(bot);

  if (legalPredictions.length === 0) {
    throw new HttpsError(
      "failed-precondition",
      "No legal bot predictions are available."
    );
  }

  let estimatedTricks = 0;

  for (const card of bot.hand) {

    const rank = cardRankValue(card);

    // Hearts are trump.
    if (card.suit === "H") {

      if (rank >= 13) {
        estimatedTricks += 0.95;
      } else if (rank >= 10) {
        estimatedTricks += 0.75;
      } else if (rank >= 7) {
        estimatedTricks += 0.50;
      } else {
        estimatedTricks += 0.25;
      }

    } else {

      if (rank === 14) {
        estimatedTricks += 0.80;
      } else if (rank === 13) {
        estimatedTricks += 0.55;
      } else if (rank === 12) {
        estimatedTricks += 0.35;
      } else if (rank >= 10) {
        estimatedTricks += 0.15;
      } else {
        estimatedTricks += 0.05;
      }
    }
  }

  // Choose the legal prediction closest to
  // the estimated number of tricks.
  return legalPredictions.reduce(
    (best, prediction) => {

      const bestDistance = Math.abs(
        best - estimatedTricks
      );

      const currentDistance = Math.abs(
        prediction - estimatedTricks
      );

      return currentDistance < bestDistance
        ? prediction
        : best;
    }
  );
}


// --------------------------------------------------
// GET LEGAL CARDS FOR BOT
// --------------------------------------------------

function getLegalBotCards(bot) {

  const hand = bot.hand || [];

  if (hand.length === 0) {
    return [];
  }

  const plays = bot.currentTrickPlays || [];

  // Leading a trick: any card is legal.
  if (plays.length === 0) {
    return [...hand];
  }

  const leadSuit = plays[0].card.suit;

  const matchingCards = hand.filter(
    card => card.suit === leadSuit
  );

  // Must follow the lead suit if possible.
  if (matchingCards.length > 0) {
    return matchingCards;
  }

  // Otherwise any remaining card is legal.
  return [...hand];
}


// --------------------------------------------------
// BOT CARD STRENGTH
// --------------------------------------------------

function getBotCardStrength(card, leadSuit = null) {

  const rank = cardRankValue(card);

  if (card.suit === "H") {
    return 200 + rank;
  }

  if (
    leadSuit &&
    card.suit === leadSuit
  ) {
    return 100 + rank;
  }

  return rank;
}


// --------------------------------------------------
// CHECK WHETHER A CARD CURRENTLY WINS THE TRICK
// --------------------------------------------------

function wouldBotCardWin(bot, card) {

  const plays = [
    ...bot.currentTrickPlays,
    {
      uid: bot.uid,
      card
    }
  ];

  return determineTrickWinner(plays) === bot.uid;
}


// --------------------------------------------------
// CHOOSE BOT CARD
// BASELINE STRATEGY
// --------------------------------------------------

function chooseBotCard(bot) {

  const legalCards = getLegalBotCards(bot);

  if (legalCards.length === 0) {
    throw new HttpsError(
      "failed-precondition",
      "The bot has no legal cards."
    );
  }

  if (legalCards.length === 1) {
    return legalCards[0];
  }

  if (!Number.isInteger(bot.myPrediction)) {
    throw new HttpsError(
      "failed-precondition",
      "Bot prediction is missing."
    );
  }

  const tricksNeeded = Math.max(
    0,
    bot.myPrediction - bot.myTricksWon
  );

  const plays = bot.currentTrickPlays || [];

  const leadSuit =
    plays.length > 0
      ? plays[0].card.suit
      : null;

  // Sort from weakest to strongest.
  const sortedCards = [...legalCards].sort(
    (a, b) =>
      getBotCardStrength(a, leadSuit) -
      getBotCardStrength(b, leadSuit)
  );

  // ------------------------------------------
  // BOT HAS ALREADY REACHED ITS PREDICTION
  // ------------------------------------------

  if (tricksNeeded === 0) {

    if (plays.length === 0) {

      // Lead with a weak card.
      return sortedCards[0];
    }

    const losingCards = sortedCards.filter(
      card => !wouldBotCardWin(bot, card)
    );

    if (losingCards.length > 0) {

      // Discard a strong card without currently
      // taking the trick.
      return losingCards[
        losingCards.length - 1
      ];
    }

    // Every legal card currently wins.
    // Play the weakest available card.
    return sortedCards[0];
  }

  // ------------------------------------------
  // BOT STILL NEEDS TO WIN TRICKS
  // ------------------------------------------

  if (plays.length === 0) {

    // Lead with the strongest available card.
    return sortedCards[
      sortedCards.length - 1
    ];
  }

  const winningCards = sortedCards.filter(
    card => wouldBotCardWin(bot, card)
  );

  if (winningCards.length > 0) {

    const isLastPlayer =
      plays.length === MAX_PLAYERS - 1;

    if (isLastPlayer) {

      // Nobody plays after this bot.
      // Win with the weakest sufficient card.
      return winningCards[0];
    }

    // Other players still need to play.
    // Use the strongest available winning card.
    return winningCards[
      winningCards.length - 1
    ];
  }

  // Cannot currently win this trick.
  // Preserve stronger cards for future tricks.
  return sortedCards[0];
}


/* ========================================
   MILESTONE 6.2.D - BOT TURN RECOVERY
   ======================================== */

// --------------------------------------------------
// CHECK WHETHER ROOM CONTAINS BOTS
// --------------------------------------------------

function roomContainsBots(room) {

  return Object.values(
    room?.players || {}
  ).some(
    player => player.isBot === true
  );
}


// --------------------------------------------------
// CHECK PUBLIC GAME STATE SYNCHRONIZATION
// --------------------------------------------------

function isBotRoomSynchronized(room, state) {

  if (!room || !state) {
    return false;
  }

  return (
    room.roundNumber === state.roundNumber &&

    room.phase === state.phase &&

    (room.currentPlayerId || null) ===
      (state.currentPlayerId || null) &&

    (room.revision || 0) ===
      (state.revision || 0) &&

    room.status === (
      state.phase === "game-complete"
        ? "finished"
        : "playing"
    )
  );
}


// --------------------------------------------------
// CALCULATE HOW LONG A BOT TURN HAS BEEN STALLED
// --------------------------------------------------

function getBotTurnAgeMs(state) {

  const updatedAt =
    state.updatedAt || 0;

  const celebrationEndsAt =
    state.trickCelebrationEndsAt || 0;

  const turnAvailableAt = Math.max(
    updatedAt,
    celebrationEndsAt
  );

  return Math.max(
    0,
    Date.now() - turnAvailableAt
  );
}


// --------------------------------------------------
// RECOVER A SINGLE BOT GAME
// --------------------------------------------------

async function recoverStalledCardBotRoom(code) {

  const [roomSnapshot, stateSnapshot] =
    await Promise.all([

      db.ref(`cardRooms/${code}`).get(),

      db.ref(`cardGameState/${code}`).get()

    ]);

  let room = roomSnapshot.val();

  let state = stateSnapshot.val();

  if (!room || !state) {
    return "ignored";
  }

  if (!roomContainsBots(room)) {
    return "ignored";
  }

  if (
    room.status !== "ready" &&
    room.status !== "playing"
  ) {
    return "ignored";
  }

  // ------------------------------------------
  // RECOVER UNSYNCHRONIZED GAME PROJECTIONS
  // ------------------------------------------

  if (!isBotRoomSynchronized(room, state)) {

    const stateAgeMs =
      Date.now() - (state.updatedAt || 0);

    // Allow normal game operations enough time
    // to finish synchronizing projections.
    if (
      stateAgeMs <
      BOT_STALLED_TURN_THRESHOLD_MS
    ) {
      return "synchronizing";
    }

    console.warn("Recovering bot game projections", {
      code,
      roomRevision: room.revision || 0,
      stateRevision: state.revision || 0,
      roomPhase: room.phase,
      statePhase: state.phase
    });

    await syncGameProjections(
      code,
      state
    );

    // Re-read both records after recovery.
    const [latestRoom, latestState] =
      await Promise.all([

        db.ref(`cardRooms/${code}`).get(),

        db.ref(`cardGameState/${code}`).get()

      ]);

    room = latestRoom.val();
    state = latestState.val();

    if (!room || !state) {
      return "ignored";
    }

    if (!isBotRoomSynchronized(room, state)) {
      return "synchronizing";
    }
  }

  // ------------------------------------------
  // IGNORE COMPLETED ROUNDS AND GAMES
  // ------------------------------------------

  if (
    state.phase === "round-complete" ||
    state.phase === "game-complete"
  ) {
    return "complete";
  }

  // ------------------------------------------
  // IDENTIFY CURRENT BOT TURN
  // ------------------------------------------

  const context = getBotTurnContext(
    room,
    state
  );

  if (!context) {

    // Human turns must never be automatically
    // executed by the recovery watchdog.
    return "human-or-inactive";
  }

  // ------------------------------------------
  // CHECK WHETHER THE BOT TURN IS STALLED
  // ------------------------------------------

  const turnAgeMs = getBotTurnAgeMs(
    state
  );

  if (
    turnAgeMs <
    BOT_STALLED_TURN_THRESHOLD_MS
  ) {
    return "healthy";
  }

  // ------------------------------------------
  // GENERATE RECOVERY TASK ID
  // ------------------------------------------

  // Each one-minute recovery window gets a
  // different generation.
  //
  // Repeated watchdog executions within the
  // same window use the same deterministic ID.

  const recoveryGeneration = Math.floor(
    Date.now() / BOT_RECOVERY_INTERVAL_MS
  );

  console.warn("Stalled bot turn detected", {
    code,
    uid: context.uid,
    phase: context.phase,
    roundNumber: context.roundNumber,
    trickNumber: context.trickNumber,
    revision: context.revision,
    turnAgeMs,
    recoveryGeneration
  });

  const scheduled = await enqueueCardBotTurn(
    context,
    recoveryGeneration
  );

  return scheduled
    ? "recovered"
    : "already-scheduled";
}


// --------------------------------------------------
// SCHEDULED BOT GAME RECOVERY WATCHDOG
// --------------------------------------------------

exports.recoverStalledCardBotTurns = onSchedule(
  {
    schedule: "every 1 minutes",

    region: REGION,

    timeZone: "UTC",

    timeoutSeconds: 120,

    maxInstances: 1
  },

  async () => {

    console.info("Card bot recovery scan started");

    // Include ready rooms because a first-round
    // transaction might have committed before
    // the public room was synchronized.

    const [playingSnapshot, readySnapshot] =
      await Promise.all([

        db.ref("cardRooms")
          .orderByChild("status")
          .equalTo("playing")
          .get(),

        db.ref("cardRooms")
          .orderByChild("status")
          .equalTo("ready")
          .get()

      ]);

    const rooms = {

      ...(playingSnapshot.val() || {}),

      ...(readySnapshot.val() || {})

    };

    const botRoomCodes = Object.keys(
      rooms
    ).filter(
      code => roomContainsBots(rooms[code])
    );

    const summary = {
      scannedRooms: Object.keys(rooms).length,
      botRooms: botRoomCodes.length,
      recovered: 0,
      healthy: 0,
      alreadyScheduled: 0,
      ignored: 0,
      failed: 0
    };

    // Process rooms in batches to avoid
    // excessive concurrent database requests.

    for (
      let index = 0;
      index < botRoomCodes.length;
      index += BOT_RECOVERY_BATCH_SIZE
    ) {

      const batch = botRoomCodes.slice(
        index,
        index + BOT_RECOVERY_BATCH_SIZE
      );

      const results = await Promise.allSettled(
        batch.map(
          code => recoverStalledCardBotRoom(code)
        )
      );

      for (
        let resultIndex = 0;
        resultIndex < results.length;
        resultIndex++
      ) {

        const result = results[resultIndex];

        if (result.status === "rejected") {

          summary.failed++;

          console.error("Bot room recovery failed", {
            code: batch[resultIndex],

            errorCode:
              result.reason?.code || "unknown"
          });

          continue;
        }

        switch (result.value) {

          case "recovered":
            summary.recovered++;
            break;

          case "healthy":
            summary.healthy++;
            break;

          case "already-scheduled":
            summary.alreadyScheduled++;
            break;

          default:
            summary.ignored++;
            break;
        }
      }
    }

    console.info(
      "Card bot recovery scan completed",
      summary
    );
  }
);

/* ========================================
   END OF MILESTONE 6.2.D
   ======================================== */

