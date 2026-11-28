import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChannelAuthorizer, createRealtime, RealtimeAuthError, shouldRefetchOnHint, type RealtimeOptions } from './realtime.js';

// Fake pusher-js and laravel-echo: they record what createRealtime wires up, so the tests can drive
// the socket the way Reverb would (state changes, authorizer answers, hints) without a server.
const fake = vi.hoisted(() => {
  type Handler = (...args: any[]) => void;

  class FakePusher {
    static last: FakePusher | undefined;
    readonly connection: { state: string; bind: (event: string, handler: Handler) => void; handlers: Handler[] };
    readonly channelBinds: string[] = [];
    disconnected = false;

    constructor(
      readonly appKey: string,
      readonly config: any,
    ) {
      const handlers: Handler[] = [];
      this.connection = {
        state: 'connecting',
        handlers,
        bind: (event, handler) => {
          if (event === 'state_change') handlers.push(handler);
        },
      };
      FakePusher.last = this;
    }

    channel(name: string) {
      return {
        bind: (event: string) => {
          this.channelBinds.push(`${name}:${event}`);
        },
      };
    }

    /** Moves the fake socket to a new Pusher state, as pusher-js does. */
    setState(current: string) {
      const previous = this.connection.state;
      this.connection.state = current;
      for (const handler of this.connection.handlers) handler({ previous, current });
    }
  }

  class FakeEcho {
    static last: FakeEcho | undefined;
    readonly pusherJoins: string[] = [];
    readonly leaves: string[] = [];
    readonly listens: { name: string; handler: Handler }[] = [];
    readonly stops: string[] = [];
    readonly presences = new Map<string, unknown>();
    /**
     * Every subscription_succeeded callback bound per channel, like PresenceChannel.subscribed(). Binds persist on
     * the real channel, so every one fires on confirmation. A bind per subscribe() therefore shows up as duplicates.
     */
    readonly subscribedCallbacks = new Map<string, (() => void)[]>();
    /** Total subscribed() binds per channel name, so a test can count binds, not just calls. */
    readonly subscribedBinds = new Map<string, number>();
    disconnected = false;

    constructor(readonly config: any) {
      FakeEcho.last = this;
    }

    join(channel: string) {
      // Like Echo: one join per channel name, cached for later callers.
      if (!this.presences.has(channel)) {
        this.pusherJoins.push(channel);
        const presence = {
          listen: (name: string, handler: Handler) => {
            this.listens.push({ name, handler });
            return presence;
          },
          stopListening: (name: string) => {
            this.stops.push(name);
            return presence;
          },
          subscribed: (callback: () => void) => {
            const list = this.subscribedCallbacks.get(channel) ?? [];
            list.push(callback);
            this.subscribedCallbacks.set(channel, list);
            this.subscribedBinds.set(channel, (this.subscribedBinds.get(channel) ?? 0) + 1);
            return presence;
          },
        };
        this.presences.set(channel, presence);
      }
      return this.presences.get(channel);
    }

    /** Reverb confirms the subscription (pusher:subscription_succeeded). Fires every bound callback for the channel. */
    succeed(channel: string) {
      for (const callback of this.subscribedCallbacks.get(channel) ?? []) {
        callback();
      }
    }

    leave(channel: string) {
      this.leaves.push(channel);
      this.presences.delete(channel);
    }

    disconnect() {
      this.disconnected = true;
    }
  }

  return { FakePusher, FakeEcho };
});

vi.mock('pusher-js', () => ({ default: fake.FakePusher }));
vi.mock('laravel-echo', () => ({ default: fake.FakeEcho }));

const AUTH_URL = 'https://api.test/broadcasting/auth';
const TOKEN = 'tok-secret-123';

function recordingFetch(status = 200, body: unknown = { auth: 'key:sig' }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return { calls, fetchImpl };
}

function options(overrides: Partial<RealtimeOptions> & { fetch: typeof fetch }): RealtimeOptions {
  return {
    appKey: 'app-key',
    wsHost: 'realtime.test',
    scheme: 'https',
    authEndpoint: AUTH_URL,
    auth: { mode: 'cookie' },
    ...overrides,
  };
}

const headersOf = (init: RequestInit) => new Headers(init.headers as HeadersInit);

describe('createChannelAuthorizer: cookie mode', () => {
  it('sends the session cookie and the XSRF header from the token function', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const authorize = createChannelAuthorizer(options({ fetch: fetchImpl, auth: { mode: 'cookie', csrf: () => 'xsrf-value' } }));

    await authorize('1.2', 'presence-doctor.42');

    expect(calls[0]?.init.credentials).toBe('include');
    expect(headersOf(calls[0]!.init).get('X-XSRF-TOKEN')).toBe('xsrf-value');
    expect(headersOf(calls[0]!.init).has('Authorization')).toBe(false);
  });

  it('sends no XSRF header when csrf is false', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const authorize = createChannelAuthorizer(options({ fetch: fetchImpl, auth: { mode: 'cookie', csrf: false } }));

    await authorize('1.2', 'presence-doctor.42');

    expect(headersOf(calls[0]!.init).has('X-XSRF-TOKEN')).toBe(false);
  });

  it('sends no XSRF header when no cookie can be read (no browser document in tests)', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const authorize = createChannelAuthorizer(options({ fetch: fetchImpl, auth: { mode: 'cookie' } }));

    await authorize('1.2', 'presence-doctor.42');

    expect(headersOf(calls[0]!.init).has('X-XSRF-TOKEN')).toBe(false);
  });
});

describe('createChannelAuthorizer: default cookie path', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads and URL-decodes the XSRF-TOKEN cookie when csrf is left at its default', async () => {
    vi.stubGlobal('document', { cookie: 'other=1; XSRF-TOKEN=a%3Db' });
    const { calls, fetchImpl } = recordingFetch();
    const authorize = createChannelAuthorizer(options({ fetch: fetchImpl, auth: { mode: 'cookie' } }));

    await authorize('1.2', 'presence-doctor.42');

    expect(headersOf(calls[0]!.init).get('X-XSRF-TOKEN')).toBe('a=b');
  });
});

describe('createChannelAuthorizer: bearer mode', () => {
  it('sends the token as an Authorization header and omits credentials', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const authorize = createChannelAuthorizer(options({ fetch: fetchImpl, auth: { mode: 'bearer', getToken: async () => TOKEN } }));

    await authorize('1.2', 'presence-user.7');

    expect(headersOf(calls[0]!.init).get('Authorization')).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.init.credentials).toBe('omit');
    expect(headersOf(calls[0]!.init).has('X-XSRF-TOKEN')).toBe(false);
  });

  it('never puts the token in the URL or the body', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const authorize = createChannelAuthorizer(options({ fetch: fetchImpl, auth: { mode: 'bearer', getToken: () => TOKEN } }));

    await authorize('1.2', 'presence-user.7');

    expect(calls[0]?.url).toBe(AUTH_URL);
    expect(calls[0]?.url).not.toContain(TOKEN);
    expect(String(calls[0]?.init.body)).not.toContain(TOKEN);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ socket_id: '1.2', channel_name: 'presence-user.7' });
  });

  it('sends no Authorization header when signed out', async () => {
    const { calls, fetchImpl } = recordingFetch();
    const authorize = createChannelAuthorizer(options({ fetch: fetchImpl, auth: { mode: 'bearer', getToken: () => null } }));

    await authorize('1.2', 'presence-user.7');

    expect(headersOf(calls[0]!.init).has('Authorization')).toBe(false);
  });
});

describe('createChannelAuthorizer: refusals', () => {
  it('throws RealtimeAuthError with the status and no token in the message', async () => {
    const { fetchImpl } = recordingFetch(403, { message: 'Forbidden' });
    const authorize = createChannelAuthorizer(options({ fetch: fetchImpl, auth: { mode: 'bearer', getToken: () => TOKEN } }));

    const error = await authorize('1.2', 'presence-doctor.42').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RealtimeAuthError);
    expect(error).toMatchObject({ status: 403 });
    expect(String((error as Error).message)).not.toContain(TOKEN);
  });
});

describe('shouldRefetchOnHint (queue_version rule)', () => {
  it('refetches when nothing is held yet', () => {
    expect(shouldRefetchOnHint(null, 3)).toBe(true);
    expect(shouldRefetchOnHint(undefined, 3)).toBe(true);
  });

  it('refetches on a newer version', () => {
    expect(shouldRefetchOnHint(4, 5)).toBe(true);
  });

  it('refetches on an equal version (a missed hint may have moved the queue)', () => {
    expect(shouldRefetchOnHint(4, 4)).toBe(true);
  });

  it('skips a stale hint with an older version', () => {
    expect(shouldRefetchOnHint(4, 3)).toBe(false);
  });
});

describe('createRealtime', () => {
  const AUTH_URL_BASE = 'https://api.test/api/v1/broadcasting/auth';

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function build(overrides: Partial<RealtimeOptions> = {}, fetchImpl = recordingFetch().fetchImpl) {
    const client = createRealtime({
      appKey: 'app-key',
      wsHost: 'realtime.test',
      scheme: 'https',
      authEndpoint: AUTH_URL_BASE,
      auth: { mode: 'bearer', getToken: async () => TOKEN },
      fetch: fetchImpl,
      ...overrides,
    });
    return { client, pusher: fake.FakePusher.last!, echo: fake.FakeEcho.last! };
  }

  /** Runs the customHandler pusher-js would run for a channel and resolves with its callback result. */
  function authorizeThroughPusher(pusher: InstanceType<typeof fake.FakePusher>, channelName: string) {
    const handler = pusher.config.channelAuthorization.customHandler as (
      params: { socketId: string; channelName: string },
      callback: (error: unknown, data: unknown) => void,
    ) => void;
    return new Promise<{ error: unknown; data: unknown }>((resolve) => {
      handler({ socketId: '1.2', channelName }, (error, data) => resolve({ error, data }));
    });
  }

  it('uses the Reverb port defaults by scheme and honours an explicit port', () => {
    expect(build({ scheme: 'https' }).pusher.config.wsPort).toBe(443);
    expect(build({ scheme: 'http' }).pusher.config.wsPort).toBe(80);
    expect(build({ scheme: 'http', wsPort: 8080 }).pusher.config.wsPort).toBe(8080);
  });

  it('passes the authorizer through channelAuthorization and leaves Echo interceptors off', () => {
    const { pusher, echo } = build();

    expect(pusher.config.channelAuthorization.customHandler).toBeTypeOf('function');
    expect(pusher.config.authorizer).toBeUndefined();
    expect(echo.config.withoutInterceptors).toBe(true);
  });

  it('joins the presence channel and delivers hints under the .Event listener name', () => {
    const { client, echo } = build();
    const onHint = vi.fn();

    client.subscribe('doctor.42', ['WalkInRegistered'], onHint);

    expect(echo.pusherJoins).toEqual(['doctor.42']);
    expect(echo.listens.map((l) => l.name)).toEqual(['.WalkInRegistered']);
    echo.listens[0]!.handler({ doctor_profile_id: 42 });
    expect(onHint).toHaveBeenCalledWith('WalkInRegistered', { doctor_profile_id: 42 });
  });

  it('joins a channel once for two subscribers and leaves only after the last unsubscribe', () => {
    const { client, echo } = build();
    const first = client.subscribe('doctor.42', ['WalkInRegistered'], () => {});
    const second = client.subscribe('doctor.42', ['WalkInRegistered'], () => {});

    expect(echo.pusherJoins).toEqual(['doctor.42']);

    first();
    expect(echo.leaves).toEqual([]);

    second();
    expect(echo.leaves).toEqual(['doctor.42']);
  });

  it('fires onSubscriptionError exactly once for one refused subscription, with the real status', async () => {
    const onSubscriptionError = vi.fn();
    const { fetchImpl } = recordingFetch(403, { message: 'Forbidden' });
    const { client, pusher } = build({ onSubscriptionError }, fetchImpl);

    client.subscribe('doctor.42', ['WalkInRegistered'], () => {});
    client.subscribe('doctor.42', ['WalkInRegistered'], () => {});
    const result = await authorizeThroughPusher(pusher, 'presence-doctor.42');

    expect(onSubscriptionError).toHaveBeenCalledTimes(1);
    expect(onSubscriptionError).toHaveBeenCalledWith('presence-doctor.42', 403);
    expect(result.error).toBeInstanceOf(Error);
    expect(result.data).toBeNull();
    expect(pusher.channelBinds).toEqual([]);
  });

  it('keeps the channel joined for a second subscriber when the first unsubscribes twice', () => {
    const { client, echo } = build();
    const firstHint = vi.fn();
    const secondHint = vi.fn();
    const first = client.subscribe('doctor.42', ['WalkInRegistered'], firstHint);
    client.subscribe('doctor.42', ['WalkInRegistered'], secondHint);

    first();
    first();

    expect(echo.leaves).toEqual([]);
    echo.listens[1]!.handler({ doctor_profile_id: 42 });
    expect(secondHint).toHaveBeenCalledWith('WalkInRegistered', { doctor_profile_id: 42 });
  });

  it('reports a 401 as 401, not as a fake 0', async () => {
    const onSubscriptionError = vi.fn();
    const { fetchImpl } = recordingFetch(401, { message: 'Unauthenticated' });
    const { pusher } = build({ onSubscriptionError }, fetchImpl);

    await authorizeThroughPusher(pusher, 'presence-doctor.42');

    expect(onSubscriptionError).toHaveBeenCalledWith('presence-doctor.42', 401);
  });

  it('returns the auth payload to pusher-js on success and reports nothing', async () => {
    const onSubscriptionError = vi.fn();
    const { fetchImpl } = recordingFetch(200, { auth: 'key:sig' });
    const { pusher } = build({ onSubscriptionError }, fetchImpl);

    const result = await authorizeThroughPusher(pusher, 'presence-doctor.42');

    expect(result).toEqual({ error: null, data: { auth: 'key:sig' } });
    expect(onSubscriptionError).not.toHaveBeenCalled();
  });

  it('reports the current state to a late listener and then each change', () => {
    const { client, pusher } = build();
    expect(client.state()).toBe('connecting');

    pusher.setState('connected');
    expect(client.state()).toBe('connected');

    const listener = vi.fn();
    client.onConnectionChange(listener);
    expect(listener).toHaveBeenLastCalledWith('connected');

    pusher.setState('unavailable');
    expect(listener).toHaveBeenLastCalledWith('unavailable');
  });

  it('maps a reconnect as connected, connecting, connected', () => {
    const { client, pusher } = build();
    const seen: string[] = [];
    client.onConnectionChange((state) => seen.push(state));

    pusher.setState('connected');
    pusher.setState('disconnected');
    pusher.setState('connecting');
    pusher.setState('connected');

    expect(seen).toEqual(['connecting', 'connected', 'disconnected', 'connecting', 'connected']);
  });

  it('stops a state listener after its unsubscribe runs', () => {
    const { client, pusher } = build();
    const listener = vi.fn();
    const stop = client.onConnectionChange(listener);
    listener.mockClear();

    stop();
    pusher.setState('connected');

    expect(listener).not.toHaveBeenCalled();
  });

  it('disconnect closes the socket and drops every listener', () => {
    const { client, pusher, echo } = build();
    const listener = vi.fn();
    client.onConnectionChange(listener);
    listener.mockClear();

    client.disconnect();
    pusher.setState('connected');

    expect(echo.disconnected).toBe(true);
    expect(listener).not.toHaveBeenCalled();
  });

  it('refuses an unknown event and a channel the contract does not send that event on', () => {
    const { client } = build();

    expect(() => client.subscribe('doctor.42', ['NotAnEvent' as never], () => {})).toThrow(/Unknown realtime event/);
    expect(() => client.subscribe('user.7', ['WalkInRegistered'], () => {})).toThrow(/not sent on channel/);
  });

  it('refuses prototype keys as events, proving Object.hasOwn blocks inherited names', () => {
    const { client } = build();

    expect(() => client.subscribe('doctor.42', ['constructor' as never], () => {})).toThrow(/Unknown realtime event "constructor"/);
    expect(() => client.subscribe('doctor.42', ['__proto__' as never], () => {})).toThrow(/Unknown realtime event "__proto__"/);
  });

  it('accepts a channel that matches a contract template, with the id filled in', () => {
    const { client, echo } = build();

    client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {});
    client.subscribe('clinic.5.queue', ['WalkInRegistered'], () => {});

    expect(echo.pusherJoins).toEqual(['clinic.5', 'clinic.5.queue']);
  });

  describe('onSubscribed (subscription_succeeded signal)', () => {
    it('fires once when the server confirms the subscription', () => {
      const { client, echo } = build();
      const onSubscribed = vi.fn();

      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, onSubscribed);
      expect(onSubscribed).not.toHaveBeenCalled();

      echo.succeed('clinic.5');
      expect(onSubscribed).toHaveBeenCalledTimes(1);
    });

    it('is optional: subscribe without it still works and fires nothing', () => {
      const { client, echo } = build();
      const onHint = vi.fn();

      client.subscribe('clinic.5', ['DoctorCheckedIn'], onHint);

      expect(() => echo.succeed('clinic.5')).not.toThrow();
      expect(onHint).not.toHaveBeenCalled();
    });

    it('fires again after a reconnect re-subscribes, and not while the socket is down', () => {
      const { client, pusher, echo } = build();
      const onSubscribed = vi.fn();

      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, onSubscribed);
      pusher.setState('connected');
      echo.succeed('clinic.5');
      expect(onSubscribed).toHaveBeenCalledTimes(1);

      pusher.setState('unavailable');
      expect(onSubscribed).toHaveBeenCalledTimes(1);

      pusher.setState('connecting');
      pusher.setState('connected');
      echo.succeed('clinic.5');
      expect(onSubscribed).toHaveBeenCalledTimes(2);
    });

    it('gives a late second subscriber the signal at once when the channel is already confirmed', () => {
      const { client, echo } = build();
      const first = vi.fn();
      const late = vi.fn();

      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, first);
      echo.succeed('clinic.5');
      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, late);

      expect(late).toHaveBeenCalledTimes(1);
      expect(first).toHaveBeenCalledTimes(1);
      expect(echo.pusherJoins).toEqual(['clinic.5']);
    });

    it('does not fire a late second subscriber before the channel is confirmed, then fires once for both', () => {
      const { client, echo } = build();
      const first = vi.fn();
      const late = vi.fn();

      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, first);
      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, late);
      expect(late).not.toHaveBeenCalled();

      echo.succeed('clinic.5');
      expect(first).toHaveBeenCalledTimes(1);
      expect(late).toHaveBeenCalledTimes(1);
    });

    it('stops calling a subscriber whose unsubscribe ran, and keeps the channel for the others', () => {
      const { client, echo } = build();
      const gone = vi.fn();
      const stays = vi.fn();

      const unsubscribeGone = client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, gone);
      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, stays);
      unsubscribeGone();
      echo.succeed('clinic.5');

      expect(gone).not.toHaveBeenCalled();
      expect(stays).toHaveBeenCalledTimes(1);
      expect(echo.leaves).toEqual([]);
    });

    it('a refused channel never fires it: a 403 reaches onSubscriptionError and onSubscribed stays silent', async () => {
      const onSubscriptionError = vi.fn();
      const { fetchImpl } = recordingFetch(403, { message: 'Forbidden' });
      const { client, pusher, echo } = build({ onSubscriptionError }, fetchImpl);
      const onSubscribed = vi.fn();

      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, onSubscribed);
      pusher.setState('connected');
      // pusher-js runs the authorizer, the server refuses, and no subscription_succeeded follows.
      await authorizeThroughPusher(pusher, 'presence-clinic.5');

      expect(onSubscriptionError).toHaveBeenCalledTimes(1);
      expect(onSubscriptionError).toHaveBeenCalledWith('presence-clinic.5', 403);
      expect(onSubscribed).not.toHaveBeenCalled();
      expect(echo.subscribedCallbacks.get('clinic.5')).toHaveLength(1);
    });

    it('binds the Echo confirmation once per channel, however many subscribers join', () => {
      const { client, echo } = build();

      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, vi.fn());
      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, vi.fn());
      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {});

      expect(echo.subscribedBinds.get('clinic.5')).toBe(1);
    });

    it('a throwing late subscriber is undone: the error reaches the caller and the reference count does not leak', () => {
      const { client, echo } = build();
      const confirmed = vi.fn();
      const keep = client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, confirmed);
      echo.succeed('clinic.5');
      const throwing = vi.fn(() => {
        throw new Error('boom');
      });

      expect(() => client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, throwing)).toThrow('boom');
      expect(throwing).toHaveBeenCalledTimes(1);

      // The failed subscribe must not hold a count: one unsubscribe for the kept subscriber leaves the channel.
      keep();
      expect(echo.leaves).toEqual(['clinic.5']);
    });

    it('one throwing confirmation listener does not starve the others, and the error is rethrown after all ran', () => {
      const { client, echo } = build();
      const after = vi.fn();

      client.subscribe(
        'clinic.5',
        ['DoctorCheckedIn'],
        () => {},
        () => {
          throw new Error('first listener failed');
        },
      );
      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, after);

      expect(() => echo.succeed('clinic.5')).toThrow('first listener failed');
      expect(after).toHaveBeenCalledTimes(1);
    });

    it('a listener whose unsubscribe runs earlier in the same confirmation fan-out is not called', () => {
      const { client, echo } = build();
      const victim = vi.fn();
      let unsubscribeVictim: () => void = () => {};
      client.subscribe(
        'clinic.5',
        ['DoctorCheckedIn'],
        () => {},
        () => unsubscribeVictim(),
      );
      unsubscribeVictim = client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, victim);

      echo.succeed('clinic.5');

      expect(victim).not.toHaveBeenCalled();
    });

    describe('disconnect resets the confirmation', () => {
      // Nothing confirms while the socket is down, so a subscriber that joins then must not be told "live".
      const DOWN_STATES = ['connecting', 'unavailable', 'disconnected', 'failed'] as const;

      it.each(DOWN_STATES)('a late subscriber after the socket moves to %s is not called from the stale confirmation', (down) => {
        const { client, pusher, echo } = build();
        const first = vi.fn();
        client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, first);
        pusher.setState('connected');
        echo.succeed('clinic.5');
        expect(first).toHaveBeenCalledTimes(1);

        pusher.setState(down);
        const late = vi.fn();
        client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, late);

        expect(late).not.toHaveBeenCalled();
        expect(first).toHaveBeenCalledTimes(1);
      });

      it.each(DOWN_STATES)('after %s, a late subscriber gets the signal only once the server confirms again', (down) => {
        const { client, pusher, echo } = build();
        client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, vi.fn());
        pusher.setState('connected');
        echo.succeed('clinic.5');

        pusher.setState(down);
        const late = vi.fn();
        client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, late);
        pusher.setState('connected');
        expect(late).not.toHaveBeenCalled();

        echo.succeed('clinic.5');
        expect(late).toHaveBeenCalledTimes(1);
      });
    });

    it('a late subscriber to a channel that was never confirmed gets nothing', () => {
      const { client } = build();
      const late = vi.fn();

      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {});
      client.subscribe('clinic.5', ['DoctorCheckedIn'], () => {}, late);

      expect(late).not.toHaveBeenCalled();
    });
  });
});
