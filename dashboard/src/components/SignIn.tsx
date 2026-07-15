'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { getAddress, isConnected, requestAccess, signTransaction } from '@stellar/freighter-api';
import { api, ForbiddenError } from '@/lib/api';
import { clearSession, getProvenAddress, setSession, subscribe } from '@/lib/session';
import { shortAddress } from '@/lib/format';

/**
 * SEP-10 reviewer sign-in.
 *
 * CONNECTED IS NOT AUTHENTICATED. Freighter being connected means the
 * extension told us an address; it is an unverified claim, and anyone can make
 * it. Authenticated means the holder of that address's secret key signed a
 * server-minted challenge and the server issued a session token against it.
 * Only the second grants any authority. The old console conflated them —
 * `reviewer` defaulted to the string 'console-operator' and connecting merely
 * overwrote it — which is why this component renders the two states as
 * visibly, deliberately different things rather than two shades of "ok".
 */

/** Read the session through a store subscription so every consumer agrees. */
function useProvenAddress() {
  return useSyncExternalStore(subscribe, getProvenAddress, () => null);
}

type Phase = 'idle' | 'requesting' | 'signing' | 'verifying';

const PHASE_LABEL: Record<Exclude<Phase, 'idle'>, string> = {
  requesting: 'Requesting wallet…',
  signing: 'Awaiting signature…',
  verifying: 'Verifying proof…',
};

export function SignIn() {
  const provenAddress = useProvenAddress();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    isConnected()
      .then((res) => {
        if (active) setAvailable(res.isConnected);
      })
      .catch(() => {
        if (active) setAvailable(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const signIn = useCallback(async () => {
    setError(null);
    try {
      setPhase('requesting');
      const access = await requestAccess();
      if (access.error) throw new Error(access.error.message);
      const account = access.address ? access : await getAddress();
      if (account.error) throw new Error(account.error.message);
      if (!account.address) throw new Error('Freighter returned no address.');

      // The challenge is minted for this exact address; a challenge for A
      // cannot be redeemed by B, so the address we ask for is the identity we
      // end up proving.
      const challenge = await api.getChallenge(account.address);

      setPhase('signing');
      // Pin the signer to the address we requested the challenge for. Without
      // `address`, Freighter would sign with whatever account is selected,
      // which may have changed since — the server would reject the mismatch,
      // but the operator would see an opaque failure instead of the right key.
      const signed = await signTransaction(challenge.xdr, {
        address: account.address,
      });
      if (signed.error) throw new Error(signed.error.message);

      setPhase('verifying');
      const result = await api.verifyChallenge(signed.signedTxXdr);
      // Token goes straight into the in-memory store — never logged, never
      // rendered, never persisted. See lib/session.ts for why.
      //
      // The address recorded is the one we minted the challenge for, not
      // anything the server echoed (it returns only a token). Verification
      // rejects a signature from any key but that account's, so reaching this
      // line proves this address and no other.
      setSession(result.token, account.address);
    } catch (err) {
      if (err instanceof ForbiddenError) {
        // Proven, but not a reviewer. Say so precisely: signing in again with
        // the same key cannot fix this, and pretending otherwise sends the
        // operator in a loop.
        setError('Key proven, but this address is not on the reviewer allowlist.');
      } else {
        setError(err instanceof Error ? err.message : 'Sign-in failed.');
      }
    } finally {
      setPhase('idle');
    }
  }, []);

  if (available === false) {
    return (
      <a
        href="https://www.freighter.app/"
        target="_blank"
        rel="noopener noreferrer"
        className="mono rounded-sm border border-line px-3 py-1.5 text-xs text-text-lo transition-colors hover:border-line-bright hover:text-text-mid focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        Install Freighter →
      </a>
    );
  }

  // AUTHENTICATED. The address shown here was proven to the server, so it is
  // stated as such — "proven", with the key glyph and a solid border. Nothing
  // else in this console gets to look like this.
  if (provenAddress) {
    return (
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-2.5 rounded-sm border border-safe bg-safe/10 px-3 py-1.5">
          <span className="text-safe" aria-hidden="true">
            ⚿
          </span>
          <div className="leading-none">
            <div className="eyebrow mb-1 !text-[0.5625rem] text-safe/70">reviewer proven</div>
            <div className="mono text-xs font-semibold text-safe">
              {shortAddress(provenAddress)}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={clearSession}
          title="Discard this session token"
          className="mono rounded-sm border border-line px-2 py-1.5 text-[0.625rem] uppercase tracking-wider text-text-lo transition-colors hover:border-alert/60 hover:text-alert focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-alert"
        >
          Sign out
        </button>
      </div>
    );
  }

  // UNAUTHENTICATED. Deliberately plain and unreassuring — the console is
  // read-only until a key is proven, and it should look like it.
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={signIn}
        disabled={phase !== 'idle' || available === null}
        className="mono rounded-sm border border-accent/50 bg-accent/10 px-3 py-1.5 text-xs text-accent transition-colors hover:bg-accent/20 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-wait disabled:opacity-50"
      >
        {phase === 'idle' ? 'Sign in with Freighter' : PHASE_LABEL[phase]}
      </button>
      {error && (
        <p className="mono max-w-[22rem] text-right text-[0.625rem] leading-snug text-alert">
          {error}
        </p>
      )}
    </div>
  );
}
