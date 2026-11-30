
"use strict";

const crypto = require("node:crypto");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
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

      // Temporary restriction until bot gameplay
      // is implemented.
      const hasBots = Object.values(
        initialRoom.players || {}
      ).some(player => player.isBot === true);

      if (hasBots) {
        throw new HttpsError(
          "failed-precondition",
          "Bot gameplay is not available yet."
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
            return null;
          }

          if (
            room.hostId !== uid ||
            room.status !== "waiting"
          ) {
            return undefined;
          }

          const currentIds = Object.keys(
            room.players || {}
          );

          if (
            currentIds.length !== MAX_PLAYERS ||
            currentIds.some(id => !ids.includes(id))
          ) {
            return undefined;
          }

          // Recheck bot presence inside transaction.
          const currentHasBots = Object.values(
            room.players || {}
          ).some(player => player.isBot === true);

          if (currentHasBots) {
            return undefined;
          }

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
// SUBMIT CARD PREDICTION — ROUNDS 1 TO 13
// --------------------------------------------------

exports.submitCardPrediction = onCall(
  { region: REGION },
  async (request) => {
    try {
      const uid = requireUser(request);
      const code = validateCode(request.data?.code);
      const prediction = request.data?.prediction;

      // Require the client to identify the round.
      const expectedRound = validateRoundNumber(
        request.data?.roundNumber
      );

      validatePrediction(
        prediction,
        expectedRound
      );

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

          // Reject delayed requests from older rounds.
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

          // Calculate the rotating prediction order.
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

          // The last bidder cannot make the total
          // predictions equal the round number.
          const isLastBidder =
            index === MAX_PLAYERS - 1;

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

          // Save the accepted prediction.
          state.predictions[uid] = prediction;

          if (!isLastBidder) {

            // Advance to the next bidder.
            state.currentPlayerId =
              order[index + 1];

          } else {

            // All four predictions are complete.
            state.phase = "playing";

            // The starting player leads the first trick.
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
      // Synchronize private hands and public state.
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

    } catch (error) {
      normalizeError(error);
    }
  }
);

// --------------------------------------------------
// PLAY CARD
// --------------------------------------------------


// --------------------------------------------------
// PLAY CARD — ROUNDS 1 TO 13
// --------------------------------------------------

exports.playCard = onCall(
  { region: REGION },
  async (request) => {
    try {
      const uid = requireUser(request);
      const code = validateCode(request.data?.code);

      const requestedCard = request.data?.card;

      // Require the client to identify the round.
      const expectedRound = validateRoundNumber(
        request.data?.roundNumber
      );

      if (!isValidCard(requestedCard)) {
        throw new HttpsError(
          "invalid-argument",
          "Invalid card."
        );
      }

      // Accept only the expected card properties.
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

      // Reject requests belonging to another round.
      if (initialState.roundNumber !== expectedRound) {
        throw new HttpsError(
          "failed-precondition",
          "The round has changed."
        );
      }

      const state = await updateGameState(
        code,
        state => {
          const order = state.playerOrder || [];

          // Validate player membership.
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

          // Validate the round again inside the transaction.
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
          // A card can only be played once per round.
          if (
            previousPlays.some(
              c => cardId(c) === selectedCardId
            )
          ) {
            return state;
          }

          // Prevent the next trick from starting
          // until the previous trick celebration ends.
          if (
            (state.trickCelebrationEndsAt || 0) > Date.now()
          ) {
            throw new HttpsError(
              "failed-precondition",
              "Trick celebration is in progress. Please wait."
            );
          }

          // Verify the game is accepting card plays.
          if (state.phase !== "playing") {
            throw new HttpsError(
              "failed-precondition",
              "The game is not in the playing phase."
            );
          }

          // Verify that it is this player's turn.
          if (state.currentPlayerId !== uid) {
            throw new HttpsError(
              "failed-precondition",
              "It is not your turn."
            );
          }

          const hand = state.hands?.[uid] || [];

          // Validate card ownership.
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

          // Validate the current trick number.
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

          // Prevent duplicate plays within a trick.
          if (
            plays.length >= MAX_PLAYERS ||
            plays.some(play => play.uid === uid)
          ) {
            throw new HttpsError(
              "failed-precondition",
              "You have already played in this trick."
            );
          }

          // Enforce follow-suit rule.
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

          // Remove the card from the authoritative hand.
          state.hands[uid] = hand.filter(
            c => cardId(c) !== selectedCardId
          );

          // Record the played card for duplicate protection.
          state.playedCards[uid] = [
            ...previousPlays,
            card
          ];

          // Add the card to the current trick.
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

            // Advance clockwise to the next player.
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

            // Increment the winner's trick count.
            state.tricksWon[winnerUid] =
              (state.tricksWon[winnerUid] || 0) + 1;

            const completedTrick = {
              trickNumber,
              plays: updatedPlays,
              winnerUid
            };

            // Preserve the most recently completed trick.
            state.lastTrick = completedTrick;
            state.trickCelebrationEndsAt =
                    Date.now() + TRICK_CELEBRATION_DURATION_MS;
            // Preserve all completed tricks in this round.
            state.completedTricks = [
              ...completedTricks,
              completedTrick
            ];

            // Clear the current table.
            state.currentTrick = null;

            const roundComplete =
              state.completedTricks.length ===
              state.roundNumber;

            
        if (roundComplete) {

          const remainingCards = order.reduce(
            (sum, playerUid) =>
              sum +
              (state.hands?.[playerUid] || []).length,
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

          // Record each completed round in the authoritative transaction.
          state.scoreHistory = state.scoreHistory || {};
          state.scoreHistory[String(state.roundNumber)] = {
            ...state.roundScores
          };

          // Final game completion.
          if (state.roundNumber === MAX_ROUNDS) {

            const result = determineGameWinners(
              order,
              state.totalScores
            );

            state.phase = "game-complete";
            state.currentPlayerId = null;

            state.winnerIds = result.winnerIds;
            state.highestScore = result.highestScore;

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

          // Increment the authoritative state revision.
          state.revision =
            (state.revision || 0) + 1;

          state.updatedAt = Date.now();

          return state;
        }
      );

      // Synchronize all private hands and public state.
      await syncGameProjections(code, state);
      
      return {
        code,
        card,

        roundNumber: state.roundNumber,
        phase: state.phase,

        trickNumber: state.trickNumber || 1,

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

    } catch (error) {
      normalizeError(error);
    }
  }
);


// --------------------------------------------------
// RECOVER CARD GAME STATE
// --------------------------------------------------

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
