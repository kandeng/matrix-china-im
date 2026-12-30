/**
 * DingTalk AI-Card streaming (outbound).
 *
 * Ported from openclaw-china `extensions/dingtalk/src/card.ts` (MIT, version
 * 2026.3.9-1); see /THIRD_PARTY_NOTICES.txt and /vendor/UPSTREAM.md. `fetch`, the
 * token manager, and the clock are injected so card creation/streaming is
 * unit-testable offline. Credentials replace the upstream plugin `cfg`.
 *
 * Flow: createAICard (POST /v1.0/card/instances + POST .../deliver) ->
 * streamAICard (PUT /v1.0/card/instances to flip to INPUTING, then PUT
 * /v1.0/card/streaming) -> finishAICard (finalize stream + PUT status FINISHED).
 *
 * NOTE: this module is the DingTalk *transport* for streaming cards. The generic
 * richText/card -> Matrix `m.text`/`m.image` normalization is core's job
 * (`normalizeRichText`, AMSS CARD-*), not this adapter's.
 */
import {
  DINGTALK_API_BASE,
  fetchWithTimeout,
  REQUEST_TIMEOUT,
  type FetchFn,
} from "./http.js";
import type { TokenManager } from "./token.js";
import type { DingtalkCredentials } from "./config.js";

/** AI-Card template id (DingTalk-provided streaming template). */
export const AI_CARD_TEMPLATE_ID =
  "382e4302-551d-4880-bf29-a30acfab2e71.schema";

/** AI-Card flow status codes. */
export const AICardStatus = {
  PROCESSING: "1",
  INPUTING: "2",
  FINISHED: "3",
  EXECUTING: "4",
  FAILED: "5",
} as const;

/** A live AI-Card instance (mutable: tracks whether INPUTING was entered). */
export interface AICardInstance {
  cardInstanceId: string;
  accessToken: string;
  inputingStarted: boolean;
}

export interface CardDeps {
  tokens: TokenManager;
  fetchFn?: FetchFn | undefined;
  now?: (() => number) | undefined;
  log?: ((msg: string) => void) | undefined;
}

export interface CreateAICardParams {
  creds: DingtalkCredentials;
  /** "1" = direct (IM_ROBOT), "2" = group (IM_GROUP). */
  conversationType: "1" | "2";
  conversationId: string;
  /** Sender id (direct delivery). */
  senderId?: string | undefined;
  /** Sender staffId (preferred for direct delivery). */
  senderStaffId?: string | undefined;
}

function randomSuffix(now: () => number): string {
  return `${now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Create and deliver an AI-Card. Returns the instance, or null when credentials
 * are missing or any step fails (card streaming is best-effort; the caller falls
 * back to plain markdown).
 */
export async function createAICard(
  params: CreateAICardParams,
  deps: CardDeps,
): Promise<AICardInstance | null> {
  const { creds, conversationType, conversationId, senderId, senderStaffId } =
    params;
  const now = deps.now ?? ((): number => Date.now());
  const log = deps.log;

  if (!creds.clientId || !creds.clientSecret) {
    log?.("[AICard] Error: DingTalk credentials not configured");
    return null;
  }

  try {
    const accessToken = await deps.tokens.getAccessToken(
      creds.clientId,
      creds.clientSecret,
    );
    const cardInstanceId = `card_${randomSuffix(now)}`;

    const createBody = {
      cardTemplateId: AI_CARD_TEMPLATE_ID,
      outTrackId: cardInstanceId,
      cardData: { cardParamMap: {} },
      callbackType: "STREAM",
      imGroupOpenSpaceModel: { supportForward: true },
      imRobotOpenSpaceModel: { supportForward: true },
    };

    const createResp = await fetchWithTimeout(
      `${DINGTALK_API_BASE}/v1.0/card/instances`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-acs-dingtalk-access-token": accessToken,
        },
        body: JSON.stringify(createBody),
      },
      { fetchFn: deps.fetchFn, timeoutMs: REQUEST_TIMEOUT },
    );

    if (!createResp.ok) {
      const errorText = await createResp.text();
      log?.(`[AICard] Failed to create card: HTTP ${createResp.status} - ${errorText}`);
      return null;
    }

    const isGroup = conversationType === "2";
    const deliverBody: Record<string, unknown> = {
      outTrackId: cardInstanceId,
      userIdType: 1,
    };

    if (isGroup) {
      deliverBody.openSpaceId = `dtv1.card//IM_GROUP.${conversationId}`;
      deliverBody.imGroupOpenDeliverModel = { robotCode: creds.clientId };
    } else {
      const userId = senderStaffId || senderId;
      if (!userId) {
        log?.("[AICard] Error: missing senderStaffId/senderId for IM_ROBOT delivery");
        return null;
      }
      deliverBody.openSpaceId = `dtv1.card//IM_ROBOT.${userId}`;
      deliverBody.imRobotOpenDeliverModel = { spaceType: "IM_ROBOT" };
    }

    const deliverResp = await fetchWithTimeout(
      `${DINGTALK_API_BASE}/v1.0/card/instances/deliver`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-acs-dingtalk-access-token": accessToken,
        },
        body: JSON.stringify(deliverBody),
      },
      { fetchFn: deps.fetchFn, timeoutMs: REQUEST_TIMEOUT },
    );

    if (!deliverResp.ok) {
      const errorText = await deliverResp.text();
      log?.(`[AICard] Failed to deliver card: HTTP ${deliverResp.status} - ${errorText}`);
      return null;
    }

    return { cardInstanceId, accessToken, inputingStarted: false };
  } catch (err) {
    log?.(`[AICard] Error creating card: ${String(err)}`);
    return null;
  }
}

/**
 * Stream (or finalize) card content. On the first call it flips the card to the
 * INPUTING state; then it PUTs the full content to the streaming endpoint.
 * @throws Error when a streaming call fails.
 */
export async function streamAICard(
  card: AICardInstance,
  content: string,
  finished: boolean,
  deps: CardDeps,
): Promise<void> {
  const now = deps.now ?? ((): number => Date.now());
  const log = deps.log;

  if (!card.inputingStarted) {
    const statusBody = {
      outTrackId: card.cardInstanceId,
      cardData: {
        cardParamMap: {
          flowStatus: AICardStatus.INPUTING,
          msgContent: "",
          staticMsgContent: "",
          sys_full_json_obj: JSON.stringify({ order: ["msgContent"] }),
        },
      },
    };

    const statusResp = await fetchWithTimeout(
      `${DINGTALK_API_BASE}/v1.0/card/instances`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "x-acs-dingtalk-access-token": card.accessToken,
        },
        body: JSON.stringify(statusBody),
      },
      { fetchFn: deps.fetchFn, timeoutMs: REQUEST_TIMEOUT },
    );

    if (!statusResp.ok) {
      const errorText = await statusResp.text();
      throw new Error(
        `Failed to switch to INPUTING: HTTP ${statusResp.status} - ${errorText}`,
      );
    }
    log?.("[AICard] Switched to INPUTING state");
    card.inputingStarted = true;
  }

  const streamBody = {
    outTrackId: card.cardInstanceId,
    guid: `${now()}_${Math.random().toString(36).slice(2, 8)}`,
    key: "msgContent",
    content,
    isFull: true,
    isFinalize: finished,
    isError: false,
  };

  const streamResp = await fetchWithTimeout(
    `${DINGTALK_API_BASE}/v1.0/card/streaming`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "x-acs-dingtalk-access-token": card.accessToken,
      },
      body: JSON.stringify(streamBody),
    },
    { fetchFn: deps.fetchFn, timeoutMs: REQUEST_TIMEOUT },
  );

  if (!streamResp.ok) {
    const errorText = await streamResp.text();
    throw new Error(`Failed to stream update: HTTP ${streamResp.status} - ${errorText}`);
  }
}

/**
 * Finish a card: finalize the stream with the last content, then set FINISHED.
 * A failure to set FINISHED is logged but not thrown (the stream is already
 * finalized, so the user-visible content is complete).
 */
export async function finishAICard(
  card: AICardInstance,
  content: string,
  deps: CardDeps,
): Promise<void> {
  const log = deps.log;
  await streamAICard(card, content, true, deps);

  const finishBody = {
    outTrackId: card.cardInstanceId,
    cardData: {
      cardParamMap: {
        flowStatus: AICardStatus.FINISHED,
        msgContent: content,
        staticMsgContent: "",
        sys_full_json_obj: JSON.stringify({ order: ["msgContent"] }),
      },
    },
  };

  const finishResp = await fetchWithTimeout(
    `${DINGTALK_API_BASE}/v1.0/card/instances`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "x-acs-dingtalk-access-token": card.accessToken,
      },
      body: JSON.stringify(finishBody),
    },
    { fetchFn: deps.fetchFn, timeoutMs: REQUEST_TIMEOUT },
  );

  if (!finishResp.ok) {
    log?.(`[AICard] Warning: Failed to set FINISHED state: HTTP ${finishResp.status}`);
  } else {
    log?.("[AICard] Card finished successfully");
  }
}
