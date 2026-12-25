import { createHash } from 'node:crypto';
import { hasRelayProvenance } from '../relay/provenance.js';
import { getBearerTokenFromRequest } from '../ui-auth/bearer-token.js';
import type { createUiAuth } from '../ui-auth/ui-auth.js';
import type { createRemoteClientAuthRuntime } from '../client-auth/remote-clients.js';
import type { createTunnelAuth } from '../tunnels/tunnel-auth.js';
import type { Request } from '../shared/http-contracts.js';
import type { createOpenCodeLifecycleRuntime, OpenCodeLifecycleState } from '../opencode/lifecycle.js';
import type { SessionClient } from '../openchamber-sessions/opencode-client-contract.js';
import type { createOpenCodeTrust } from '../opencode-trust/index.js';

export interface VideoFrameHost {
  openCodeLifecycleState: OpenCodeLifecycleState;
  openCodeLifecycleRuntime: Pick<ReturnType<typeof createOpenCodeLifecycleRuntime>, 'sharesLocalFilesystem'>;
  openCodeSessionClient: () => SessionClient;
  openCodeTrust: Pick<ReturnType<typeof createOpenCodeTrust>, 'isTrusted'>;
  skipStart: boolean;
}

export function videoFrameAccess(host: VideoFrameHost, ...auth: Parameters<typeof videoOwner>) {
  const { openCodeLifecycleState, openCodeLifecycleRuntime, openCodeSessionClient, openCodeTrust, skipStart } = host;
  return {
    runtime: () => localVideoRuntime(openCodeLifecycleState, openCodeLifecycleRuntime.sharesLocalFilesystem(), skipStart),
    owner: videoOwner(...auth),
    session: async (sessionID: string, signal: AbortSignal) => {
      const session = await openCodeSessionClient().session.get({ sessionID }, { signal });
      if (!await openCodeTrust.isTrusted(session.location.directory)) throw new Error('Untrusted session directory');
      return session;
    },
    tempDirectory: async (signal: AbortSignal) => (await openCodeSessionClient().server.info({ signal })).paths.tmp,
  };
}

export function localVideoRuntime(state: OpenCodeLifecycleState, sharesFilesystem: boolean, skipStart: boolean | undefined) {
  if ((process.env.OPENCHAMBER_RUNTIME || 'web') !== 'web' || process.env.OPENCHAMBER_SPACE_IDLE_STOP_FILE
    || !sharesFilesystem || skipStart || state.isExternalOpenCode || state.isShuttingDown || state.isRestartingOpenCode
    || !state.isOpenCodeReady || state.useWslForOpencode) return null;
  const child = state.openCodeProcess;
  return child && child.exitCode === null && child.signalCode === null ? child : null;
}

export function videoOwner(
  ui: Pick<ReturnType<typeof createUiAuth>, 'enabled' | 'resolveAuthContext'>,
  clients: Pick<ReturnType<typeof createRemoteClientAuthRuntime>, 'authenticateBearerToken'>,
  tunnel: Pick<ReturnType<typeof createTunnelAuth>, 'classifyRequestScope'>,
) {
  return async (req: Request) => {
    if (hasRelayProvenance(req) || tunnel.classifyRequestScope(req) !== 'local'
      || req.headers.origin === 'openchamber-ui://app') return null;
    if (req.headers.authorization !== undefined) {
      const auth = await clients.authenticateBearerToken(getBearerTokenFromRequest(req), req);
      const client = auth?.client;
      if (!auth?.ok || !client?.id || (client.clientKind !== 'browser' && client.clientKind !== 'mobile')
        || !client.authMethod || !['password', 'passkey', 'pairing', 'account-grant'].includes(client.authMethod)) return null;
      return `client:${client.id}`;
    }
    if (!ui.enabled) return null;
    const auth = await ui.resolveAuthContext(req, null, { allowClientAuth: false, allowUrlToken: false });
    return auth?.type === 'session' && auth.token ? `session:${createHash('sha256').update(auth.token).digest('hex')}` : null;
  };
}
