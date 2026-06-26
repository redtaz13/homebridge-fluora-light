import { Agent, request as coapRequest, type IncomingMessage } from 'coap';

export const FLUORA_PROTOCOL = '1.1';

const DEFAULT_COAP_PORT = 5683;
const DEFAULT_TIMEOUT_MS = 2000;

export type FluoraRequestMethod = 'GET' | 'POST' | 'PUT';
export type FluoraRequestParams = Record<string, unknown>;
export type FluoraResponse = Record<string, unknown>;

export interface FluoraClientOptions {
  host: string;
  port?: number;
  timeoutMs?: number;
}

export interface FluoraRequest extends FluoraRequestParams {
  protocol: typeof FLUORA_PROTOCOL;
  type: string;
  method: FluoraRequestMethod;
  timestamp: string;
  request_id: number;
}

export class FluoraClient {
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;

  constructor(options: FluoraClientOptions) {
    this.host = options.host;
    this.port = options.port ?? DEFAULT_COAP_PORT;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get(type: string, params: FluoraRequestParams = {}): Promise<FluoraResponse> {
    return this.request('GET', type, params);
  }

  post(type: string, params: FluoraRequestParams = {}): Promise<FluoraResponse> {
    return this.request('POST', type, params);
  }

  put(type: string, params: FluoraRequestParams = {}): Promise<FluoraResponse> {
    return this.request('PUT', type, params);
  }

  private request(method: FluoraRequestMethod, type: string, params: FluoraRequestParams): Promise<FluoraResponse> {
    const body = this.buildRequest(method, type, params);

    return new Promise((resolve, reject) => {
      const agent = new Agent({ type: 'udp4' });
      const req = coapRequest({
        hostname: this.host,
        port: this.port,
        pathname: `/${type}`,
        method,
        confirmable: false,
        agent,
      });
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let isSettled = false;

      const settle = (callback: () => void) => {
        if (isSettled) {
          return;
        }

        isSettled = true;
        if (timeout) {
          clearTimeout(timeout);
          timeout = undefined;
        }

        this.safelyCloseAgent(agent);
        callback();
      };

      function onError(error: Error) {
        settle(() => reject(error));
      }

      function onResponse(response: IncomingMessage) {
        const chunks: Buffer[] = [];

        response.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });

        response.on('error', (error: Error) => {
          settle(() => reject(error));
        });

        response.on('end', () => {
          settle(() => {
            const responseBody = Buffer.concat(chunks).toString('utf8');
            if (!responseBody) {
              resolve({});
              return;
            }

            try {
              const parsed = JSON.parse(responseBody) as unknown;

              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                reject(new Error(`Fluora ${method} ${type} response was not a JSON object`));
                return;
              }

              resolve(parsed as FluoraResponse);
            } catch (error) {
              reject(new Error(`Fluora ${method} ${type} response was not valid JSON: ${String(error)}`));
            }
          });
        });
      }

      agent.on('error', onError);

      req.on('error', onError);
      req.on('response', onResponse);

      timeout = setTimeout(() => {
        settle(() => {
          this.safelyResetRequest(req);
          reject(new Error(`Fluora ${method} ${type} request timed out after ${this.timeoutMs}ms`));
        });
      }, this.timeoutMs);

      req.end(JSON.stringify(body));
    });
  }

  private buildRequest(method: FluoraRequestMethod, type: string, params: FluoraRequestParams): FluoraRequest {
    return {
      protocol: FLUORA_PROTOCOL,
      type,
      method,
      timestamp: new Date().toISOString(),
      request_id: Date.now(),
      ...params,
    };
  }

  private safelyCloseAgent(agent: Agent) {
    try {
      agent.close();
    } catch (error) {
      if (!this.isDgramNotRunningError(error)) {
        throw error;
      }
    }
  }

  private safelyResetRequest(req: ReturnType<typeof coapRequest>) {
    try {
      req.reset();
    } catch (error) {
      if (!this.isDgramNotRunningError(error)) {
        throw error;
      }
    }
  }

  private isDgramNotRunningError(error: unknown): boolean {
    return error instanceof Error && error.message === 'Not running';
  }
}
