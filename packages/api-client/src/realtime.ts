/**
 * Realtime helper for MediConnect (Laravel Reverb, Pusher protocol). Built on laravel-echo and pusher-js.
 *
 * Hints only: a hint says "something changed". Clients refetch the REST API to get the data; the
 * payload never carries names, phones, notes or HMO text (see generated/realtime-events.ts).
 *
 * - Cookie (web) clients: the browser sends the Sanctum session cookie; the auth request adds X-XSRF-TOKEN.
 * - Bearer (native) clients: the access token is sent as an Authorization header, never in a URL.
 * - Channel names passed to subscribe() omit the client prefix: subscribe('doctor.42') joins presence-doctor.42.
 */
import Echo from 'laravel-echo';
import Pusher from 'pusher-js';
import { readCookie } from './cookies.js';
import { REALTIME_EVENT_CHANNELS, type RealtimeEventName, type RealtimeHintMap } from './generated/realtime-events.js';

export * from './generated/realtime-events.js';

export type RealtimeConnectionState = 'connecting' | 'connected' | 'unavailable' | 'disconnected' | 'failed';

export type RealtimeAuth =
  | {
      mode: 'cookie';
      /** true (default) reads the XSRF-TOKEN cookie; a function supplies the token; false sends none. */
      csrf?: boolean | (() => string | null);
    }
  | {
      mode: 'bearer';
      getToken: () => string | null | Promise<string | null>;
    };

export interface RealtimeOptions {
  appKey: string;
  /** Reverb host, e.g. "realtime.mediconnect.ph" (no scheme). */
  wsHost: string;
  /** Reverb port, used for both ws and wss. Defaults to 443 for https and 80 for http. */
  wsPort?: number;
  scheme: 'http' | 'https';
  /** Absolute URL of Laravel's broadcasting auth route, e.g. "https://api.example/api/v1/broadcasting/auth". */
  authEndpoint: string;
  auth: RealtimeAuth;
  fetch?: typeof globalThis.fetch;
  /** Called when a channel subscription is refused (for example 403 with no ACTIVE assignment). */
  onSubscriptionError?: (channel: string, status: number) => void;
}

export interface RealtimeClient {
  /**
   * Joins a presence channel and listens for the given hint events. Returns an unsubscribe function.
   * Throws when an event is unknown or the channel is not one the contract lists for that event.
   */
  subscribe<E extends RealtimeEventName>(
    channel: string,
    events: readonly E[],
    onHint: (event: E, payload: RealtimeHintMap[E]) => void,
    /**
     * Optional. Fired once each time the server confirms this channel subscription (pusher:subscription_succeeded),
     * again after every reconnect re-subscribes, and at once if the channel is already confirmed when this subscriber joins.
     * That late call runs synchronously, inside subscribe(), before subscribe returns. If it throws, the subscribe is undone
     * and the error is rethrown. A refused subscription never fires it; use onSubscriptionError for that.
     */
    onSubscribed?: () => void,
  ): () => void;
  /** The current socket state. */
  state(): RealtimeConnectionState;
  /**
   * Listens for socket state changes. The listener is called once, right away, with the current state.
   * Returns an unsubscribe function.
   */
  onConnectionChange(listener: (state: RealtimeConnectionState) => void): () => void;
  /**
   * Closes the socket and drops every listener. The client cannot be reused afterwards: create a new one.
   */
  disconnect(): void;
}

export interface ChannelAuthPayload {
  auth: string;
  channel_data?: string;
}

/** The auth request is a POST with socket_id and channel_name in the JSON body. */
export function createChannelAuthorizer(options: RealtimeOptions) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const { auth } = options;

  return async (socketId: string, channelName: string): Promise<ChannelAuthPayload> => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    let credentials: RequestCredentials = 'omit';

    if (auth.mode === 'cookie') {
      credentials = 'include';
      const csrf = auth.csrf ?? true;
      const token = typeof csrf === 'function' ? csrf() : csrf ? readCookie('XSRF-TOKEN') : null;
      if (token) {
        headers['X-XSRF-TOKEN'] = token;
      }
    } else {
      const token = await auth.getToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }

    const response = await fetchImpl(options.authEndpoint, {
      method: 'POST',
      headers,
      credentials,
      body: JSON.stringify({ socket_id: socketId, channel_name: channelName }),
    });

    if (!response.ok) {
      throw new RealtimeAuthError(response.status);
    }

    return (await response.json()) as ChannelAuthPayload;
  };
}

export class RealtimeAuthError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Realtime channel authorization failed with status ${status}.`);
    this.name = 'RealtimeAuthError';
    this.status = status;
  }
}

/**
 * queue_version rule from the contract: refetch when a hint's version is greater than or equal to
 * the version held. An equal version can follow a missed hint, so equal is not skipped.
 * With no version held yet, always refetch.
 */
export function shouldRefetchOnHint(heldVersion: number | null | undefined, hintVersion: number): boolean {
  if (heldVersion === null || heldVersion === undefined) {
    return true;
  }
  return hintVersion >= heldVersion;
}

const PUSHER_STATE_MAP: Record<string, RealtimeConnectionState> = {
  initialized: 'connecting',
  connecting: 'connecting',
  connected: 'connected',
  unavailable: 'unavailable',
  disconnected: 'disconnected',
  failed: 'failed',
};

/** Returns true when channel (without the presence- prefix) matches one of the contract's templates for event. */
function channelAllowedFor(event: RealtimeEventName, channel: string): boolean {
  return (REALTIME_EVENT_CHANNELS[event] as readonly string[]).some((template) => {
    const pattern = template
      .replace(/^presence-/, '')
      .split(/\{[^}]+\}/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[^.]+');
    return new RegExp(`^${pattern}$`).test(channel);
  });
}

export function createRealtime(options: RealtimeOptions): RealtimeClient {
  const authorize = createChannelAuthorizer(options);
  const tls = options.scheme === 'https';
  const port = options.wsPort ?? (tls ? 443 : 80);

  const pusher = new Pusher(options.appKey, {
    // cluster is required by the type but unused when wsHost is set (Reverb).
    cluster: 'reverb',
    wsHost: options.wsHost,
    wsPort: port,
    wssPort: port,
    forceTLS: tls,
    enabledTransports: ['ws', 'wss'],
    // Every refusal is reported here, once per authorization attempt, with the real HTTP status.
    channelAuthorization: {
      customHandler: ({ socketId, channelName }, callback) => {
        authorize(socketId, channelName).then(
          (data) => callback(null, data),
          (error: unknown) => {
            const status = error instanceof RealtimeAuthError ? error.status : 0;
            options.onSubscriptionError?.(channelName, status);
            callback(error instanceof Error ? error : new Error('Realtime authorization failed.'), null);
          },
        );
      },
    },
  });

  const echo = new Echo({ broadcaster: 'reverb', client: pusher, key: options.appKey, withoutInterceptors: true });

  interface ChannelEntry {
    count: number;
    /** true while the server has confirmed the subscription and the socket has not dropped since. */
    subscribed: boolean;
    subscribedListeners: Set<() => void>;
  }

  const channels = new Map<string, ChannelEntry>();
  const stateListeners = new Set<(state: RealtimeConnectionState) => void>();

  const stateFromPusher = (current: string): RealtimeConnectionState => PUSHER_STATE_MAP[current] ?? 'disconnected';

  pusher.connection.bind('state_change', ({ current }: { current: string }) => {
    const state = stateFromPusher(current);
    if (state !== 'connected') {
      // Subscriptions are only confirmed again after the socket reconnects and pusher-js re-subscribes.
      for (const entry of channels.values()) {
        entry.subscribed = false;
      }
    }
    for (const listener of stateListeners) {
      listener(state);
    }
  });

  return {
    subscribe(channel, events, onHint, onSubscribed) {
      for (const event of events) {
        if (!Object.hasOwn(REALTIME_EVENT_CHANNELS, event)) {
          throw new Error(`Unknown realtime event "${event}".`);
        }
        if (!channelAllowedFor(event, channel)) {
          throw new Error(`Realtime event "${event}" is not sent on channel "${channel}".`);
        }
      }

      // Echo caches the channel by name, so one join serves both the first and later subscribers.
      const presence = echo.join(channel);
      let current = channels.get(channel);
      if (!current) {
        const created: ChannelEntry = { count: 0, subscribed: false, subscribedListeners: new Set() };
        current = created;
        channels.set(channel, created);
        // Bound once per entry, never per subscribe: each bind persists on the channel.
        presence.subscribed(() => {
          created.subscribed = true;
          // Snapshot, then skip any listener whose unsubscribe ran earlier in this same fan-out.
          // One throwing listener must not starve the others, so the first error is rethrown after all ran.
          let failure: { error: unknown } | undefined;
          for (const listener of [...created.subscribedListeners]) {
            if (!created.subscribedListeners.has(listener)) continue;
            try {
              listener();
            } catch (error) {
              failure ??= { error };
            }
          }
          if (failure) throw failure.error;
        });
      }
      const entry = current;
      entry.count += 1;

      const subscribedListener = onSubscribed ? () => onSubscribed() : undefined;
      if (subscribedListener) {
        entry.subscribedListeners.add(subscribedListener);
      }

      const handlers = events.map((event) => {
        const handler = (payload: unknown) => onHint(event, payload as RealtimeHintMap[typeof event]);
        presence.listen(`.${event}`, handler);
        return { event, handler };
      });

      let done = false;
      const unsubscribe = () => {
        if (done) return;
        done = true;
        for (const { event, handler } of handlers) {
          presence.stopListening(`.${event}`, handler);
        }
        if (subscribedListener) {
          entry.subscribedListeners.delete(subscribedListener);
        }
        const remaining = entry.count - 1;
        if (remaining <= 0) {
          // Only remove the entry this closure created: after disconnect() a newer entry may share the name.
          if (channels.get(channel) === entry) {
            channels.delete(channel);
            echo.leave(channel);
          }
        } else {
          entry.count = remaining;
        }
      };

      // Fired last, once the handlers and the unsubscribe are in place. If the callback throws, undo this
      // subscribe first so the reference count does not leak, then rethrow.
      if (subscribedListener && entry.subscribed) {
        try {
          subscribedListener();
        } catch (error) {
          unsubscribe();
          throw error;
        }
      }

      return unsubscribe;
    },

    state() {
      return stateFromPusher(pusher.connection.state);
    },

    onConnectionChange(listener) {
      stateListeners.add(listener);
      listener(stateFromPusher(pusher.connection.state));
      return () => {
        stateListeners.delete(listener);
      };
    },

    disconnect() {
      stateListeners.clear();
      channels.clear();
      echo.disconnect();
    },
  };
}
