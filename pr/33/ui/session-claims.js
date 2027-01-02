/**
 * ui/session-claims.js — which session `state` holds, and which running work belongs to it. No DOM.
 *
 * Opening a session and loading a saved one replace what `state` holds, and both take a while (a
 * folder to scan, videos to open, a file that waits for either). A calibration step runs for
 * seconds to minutes and writes its result to `state` when it ends. Without an owner, whichever
 * ended last won: a bundle adjustment wrote its cameras into the session opened meanwhile, and two
 * opens both added their videos to the same list.
 *
 * So each of them holds a claim from the moment the user asks for it until it has ended:
 *
 *   const claim = sessionClaims.request(onLost);   // an open or a saved file: will replace the session
 *   ...                                            // find the files, read the file
 *   if (!claim.take()) return;                     // false: something asked for later is already in
 *
 *   const claim = sessionClaims.work(onLost);      // a calibration step on the session open now
 *   const res = await request;
 *   claim.check();                                 // throws SessionReplaced if the session was replaced
 *   state.intrinsics = res;                        // so this is the session it was computed for
 *
 *   claim.end();                                   // always, in a finally
 *
 * Requests count in the order the user made them, not the order they get ready in: the last one
 * asked for wins. take() is what replaces the session, so a request that comes to nothing (a folder
 * without videos, a refused file) leaves the open session and the work on it alone.
 */

/** Thrown by claim.check() in work whose session is no longer open. Its result must go nowhere. */
export class SessionReplaced extends Error {
    constructor() { super('another session was opened'); this.name = 'SessionReplaced'; }
}

class Claim {
    constructor(claims, turn, replaces, onLost) {
        this.claims = claims;
        this.turn = turn;
        this.replaces = replaces;   // a request (open, saved file), not work on the open session
        this.onLost = onLost;
        this.lost = false;
        this.done = new Promise((resolve) => { this._resolve = resolve; });   // ended or lost
    }

    /**
     * Replace the session: the work on the one that was open and every earlier request lose their
     * claims. Returns false, and does nothing, if this request has lost its own.
     */
    take() {
        if (this.lost) return false;
        for (const c of Array.from(this.claims.live)) if (c !== this && (!c.replaces || c.turn < this.turn)) c._lose();
        return true;
    }

    /** Call it right after every `await`, before anything is written: throws SessionReplaced if the claim was lost meanwhile. */
    check() { if (this.lost) throw new SessionReplaced(); }

    /** The requests made before this one that can still replace the session. */
    earlier() { return Array.from(this.claims.live).filter(c => c.replaces && c.turn < this.turn); }

    /**
     * Wait until earlier() is empty: each has ended, or a later one has overtaken it (so a folder
     * on a share that never answers holds nothing up once another was opened). Ends early if this
     * request loses its own claim.
     */
    async afterEarlier() {
        for (let before = this.earlier(); before.length && !this.lost; before = this.earlier()) {
            await Promise.race([this.done, ...before.map(c => c.done)]);
        }
    }

    end() { this.claims.live.delete(this); this._resolve(); }

    _lose() {
        this.lost = true;
        this.end();
        if (this.onLost) this.onLost();
    }
}

export class SessionClaims {
    constructor() { this.turns = 0; this.live = new Set(); }

    /** The user asked for another session: an open, or a saved file. */
    request(onLost = null) { return this._add(true, onLost); }

    /** The user started work on the session open now. */
    work(onLost = null) { return this._add(false, onLost); }

    _add(replaces, onLost) {
        const c = new Claim(this, ++this.turns, replaces, onLost);
        this.live.add(c);
        return c;
    }
}

/** The app's claims on `state` (ui/app-state.js). */
export const sessionClaims = new SessionClaims();
