// Issue #842: the SSE /events stream, extracted verbatim from routes.mjs.
// Delegates to sse.mjs `connect`, which owns the #163 heartbeat, the slot
// limits (503) and the token guard. The aggregator exempts this long-lived
// route from the #278 idle timer before dispatching here.

import { connect } from "../sse.mjs";

export function createEventsHandler({ entry, sseMaxConnections, sseHeartbeatMs, sseRetryMs }) {
    return function handleEvents(req, res, url) {
        connect(entry, req, res, { sseMaxConnections, sseHeartbeatMs, sseRetryMs });
    };
}
