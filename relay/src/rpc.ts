import { FetchRequest } from 'ethers';

/** Creates a bounded RPC request that can only use the configured endpoint. */
export default function rpcRequest(value: string, label: string, localOnly: boolean): FetchRequest {
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid RPC URL`);
  }
  if (!['https:', 'http:'].includes(endpoint.protocol)) throw new Error(`${label} must use HTTP or HTTPS`);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (localOnly && !local) throw new Error(`${label} must use loopback for local testing`);
  if (!local && endpoint.protocol !== 'https:') throw new Error(`Use HTTPS for remote ${label}`);

  let username: string;
  let password: string;
  try {
    username = decodeURIComponent(endpoint.username);
    password = decodeURIComponent(endpoint.password);
  } catch {
    throw new Error(`${label} contains invalid RPC credentials`);
  }
  endpoint.username = '';
  endpoint.password = '';

  const request = new FetchRequest(endpoint.href);
  request.timeout = 15_000;
  if (username || password) {
    request.allowInsecureAuthentication = local;
    request.setCredentials(username, password);
  }
  const getUrl = FetchRequest.createGetUrlFunc();
  /** Rejects redirection before the library can forward a request. */
  request.getUrlFunc = async (req, signal) => {
    const response = await getUrl(req, signal);
    if (response.statusCode >= 300 && response.statusCode < 400) throw new Error(`${label} redirect rejected`);
    return response;
  };
  return request;
}
