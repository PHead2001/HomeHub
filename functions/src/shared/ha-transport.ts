// The Home Assistant transport: address validation (https only, public
// addresses only, re-checked at connect time against DNS rebinding), the pinned
// https client and the three requests HomeHub makes. Shared by the web app's
// server (src/lib/server/home-assistant.ts re-exports it behind its server-only
// guard) and the scheduled sensor check
// (functions/src/home-assistant-alerts.ts, AU3-10), so both use the same
// protections.

import type {LookupAddress} from "node:dns";
import {lookup as lookupAsync} from "node:dns/promises";
import {request as httpsRequest} from "node:https";
import {isIP} from "node:net";
import type {HomeAssistantEntitySummary} from "./ha-entities";

export class HomeAssistantError extends Error {
  constructor(public readonly userMessage: string) {
    super(userMessage);
  }
}

export type {HomeAssistantEntitySummary} from "./ha-entities";

const MAX_ENTITIES = 1000;
const REQUEST_TIMEOUT_MS = 8000;

const ipv4ToNumber = (ip: string) =>
  ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
const inV4Range = (ip: string, base: string, bits: number) => {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToNumber(ip) & mask) === (ipv4ToNumber(base) & mask);
};

// Expands any valid IPv6 text form (including a dotted IPv4 tail) to eight
// 16-bit groups.
const expandIPv6 = (address: string): number[] | null => {
  let text = address.toLowerCase().split("%")[0];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    if (isIP(dotted[2]) !== 4) return null;
    const n = ipv4ToNumber(dotted[2]);
    const high = (n >>> 16).toString(16);
    text = `${dotted[1]}${high}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(":") : []);
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = [
    ...head,
    ...Array(halves.length === 2 ? missing : 0).fill("0"),
    ...tail,
  ];
  if (all.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return all.map((group) => parseInt(group, 16));
};

// HomeHub's server runs in Google Cloud. It must never be pointed at loopback,
// private, link-local (metadata server), CGNAT or other non-public addresses.
export const isPublicAddress = (address: string): boolean => {
  const version = isIP(address);
  if (version === 4) {
    const blocked: Array<[string, number]> = [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["224.0.0.0", 4],
      ["240.0.0.0", 4],
    ];
    return !blocked.some(([base, bits]) => inV4Range(address, base, bits));
  }
  if (version === 6) {
    const groups = expandIPv6(address);
    if (!groups) return false;
    const v4 = (high: number, low: number) =>
      [high >> 8, high & 255, low >> 8, low & 255].join(".");
    const zeros = (from: number, to: number) =>
      groups.slice(from, to).every((group) => group === 0);
    // Forms that embed an IPv4 address are judged by that address, whatever the
    // notation.
    if (zeros(0, 5) && groups[5] === 0xffff) {
      return isPublicAddress(v4(groups[6], groups[7]));
    } // ::ffff:a.b.c.d
    if (zeros(0, 6)) {
      return (
        !(groups[6] === 0 && groups[7] <= 1) &&
        isPublicAddress(v4(groups[6], groups[7]))
      );
    } // ::, ::1, ::a.b.c.d
    if (groups[0] === 0x64 && groups[1] === 0xff9b && zeros(2, 6)) {
      return isPublicAddress(v4(groups[6], groups[7]));
    } // NAT64
    // 6to4
    if (groups[0] === 0x2002) return isPublicAddress(v4(groups[1], groups[2]));
    // Teredo tunnels to arbitrary hosts
    if (groups[0] === 0x2001 && groups[1] === 0) return false;
    const first = groups[0];
    return !(
      (first & 0xfe00) === 0xfc00 ||
      (first & 0xffc0) === 0xfe80 ||
      (first & 0xff00) === 0xff00
    );
  }
  return false;
};

export type Resolver = (hostname: string) => Promise<string[]>;
const defaultResolver: Resolver = async (hostname) =>
  (await lookupAsync(hostname, {all: true})).map((entry) => entry.address);

const UNREACHABLE_HINT =
  "HomeHub connects from the internet, so use an https address that works " +
  "outside your home network (for example your Nabu Casa or reverse-proxy " +
  "URL).";

export const normalizeHomeAssistantUrl = async (
  raw: string,
  resolve: Resolver = defaultResolver,
): Promise<string> => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HomeAssistantError(
      "Enter the full address, starting with https://",
    );
  }
  if (url.protocol !== "https:") {
    throw new HomeAssistantError(
      `Use an https:// address. ${UNREACHABLE_HINT}`,
    );
  }
  if (url.username || url.password) {
    throw new HomeAssistantError(
      "Remove the username and password from the address.",
    );
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa")
  ) {
    throw new HomeAssistantError(
      `That address only works inside your home. ${UNREACHABLE_HINT}`,
    );
  }
  let addresses: string[];
  try {
    addresses = isIP(host.replace(/^\[|\]$/g, "")) ?
      [host.replace(/^\[|\]$/g, "")] :
      await resolve(host);
  } catch {
    throw new HomeAssistantError(
      "That address could not be found. Check the spelling.",
    );
  }
  if (!addresses.length || !addresses.every(isPublicAddress)) {
    throw new HomeAssistantError(
      `That address points at a private network. ${UNREACHABLE_HINT}`,
    );
  }
  // AU-5: only the origin is kept. A pasted dashboard address (…/lovelace/0)
  // would otherwise become …/lovelace/0/api/states and fail with a 404.
  return url.origin;
};

export type Fetcher = typeof fetch;

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * DNS lookup for the outgoing socket that only ever yields public addresses.
 * The hostname was already validated in `normalizeHomeAssistantUrl`, but
 * `fetch` would resolve it again; a hostile DNS server could answer the check
 * with a public address and the connection with a private one (DNS rebinding).
 * Validating here, at connect time, closes that gap: the socket can only open
 * to an address that passed `isPublicAddress`.
 */
export const publicOnlyLookup =
  (resolve: Resolver) =>
    (hostname: string, options: {all?: boolean}, callback: LookupCallback) => {
      resolve(hostname).then(
        (addresses) => {
          if (!addresses.length || !addresses.every(isPublicAddress)) {
            const error: NodeJS.ErrnoException = new Error(
              "Refusing to connect to a non-public address.",
            );
            error.code = "EHOMEHUBPRIVATE";
            callback(error, options.all ? [] : "");
            return;
          }
          const entries = addresses.map((address) => ({
            address,
            family: isIP(address),
          }));
          if (options.all) callback(null, entries);
          else callback(null, entries[0].address, entries[0].family);
        },
        (error) =>
          callback(error as NodeJS.ErrnoException, options.all ? [] : ""),
      );
    };

// Statuses the fetch spec says carry no body; `new Response()` throws if given
// one.
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * Builds a `Response` from a raw status and body. Throws for statuses
 * `Response` cannot represent (outside 200-599); callers turn that into a
 * rejection.
 */
export const toResponse = (
  statusCode: number | undefined,
  chunks: Buffer[],
): Response => {
  const status = statusCode ?? 502;
  return new Response(
    NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks),
    {status},
  );
};

/**
 * GET (or a POST with a string body, for AU-14 service calls) over https whose
 * socket can only connect to public addresses (see `publicOnlyLookup`). Never
 * follows redirects, caps the body, and honours the abort signal. Returns a
 * standard `Response`.
 */
export const pinnedFetch = (resolve: Resolver): Fetcher =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.protocol !== "https:") {
      throw new HomeAssistantError(
        `Use an https:// address. ${UNREACHABLE_HINT}`,
      );
    }
    const method = init?.method === "POST" ? "POST" : "GET";
    const body =
      method === "POST" && typeof init?.body === "string" ?
        init.body :
        undefined;
    return new Promise<Response>((resolvePromise, reject) => {
      const request = httpsRequest(
        url,
        {
          method,
          headers: {
            ...(init?.headers as Record<string, string> | undefined),
            ...(body !== undefined ?
              {"Content-Length": String(Buffer.byteLength(body))} :
              {}),
          },
          lookup: publicOnlyLookup(resolve) as never,
          signal: init?.signal ?? undefined,
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          let size = 0;
          incoming.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              incoming.destroy();
              reject(
                new HomeAssistantError("Home Assistant sent too much data."),
              );
              return;
            }
            chunks.push(chunk);
          });
          incoming.on("end", () => {
            // Runs in an event listener: anything thrown here would escape
            // the promise (an uncaught exception a hostile server could
            // trigger), so every failure must become a rejection.
            try {
              resolvePromise(toResponse(incoming.statusCode, chunks));
            } catch {
              reject(
                new HomeAssistantError(
                  "That address did not respond like Home Assistant. " +
                    "Check the URL.",
                ),
              );
            }
          });
          incoming.on("error", reject);
        },
      );
      request.on("error", reject);
      request.end(body);
    });
  }) as Fetcher;

export type FetchOptions = {fetchImpl?: Fetcher; resolve?: Resolver};

/**
 * Audit 3 HH-02 (phase 6): the most scene members HomeHub reads. A longer list,
 * or one with anything but entity ids in it, is not kept at all, so the scene
 * counts as unconfirmed and is never offered or run (a cut-off list could hide
 * a lock past the cut).
 */
export const MAX_SCENE_MEMBERS = 200;

const sceneMembers = (
  value: unknown[],
): {entity_id: string[]} | Record<string, never> =>
  value.length <= MAX_SCENE_MEMBERS &&
  value.every((id) => typeof id === "string") ?
    {entity_id: value as string[]} :
    {};

/** AU-5: the plain-language reason for a failed answer. */
const answerError = (status: number) => {
  if (status >= 300 && status < 400) {
    return new HomeAssistantError(
      "Home Assistant redirected the request. " +
        "Enter the final https address instead.",
    );
  }
  if (status === 401 || status === 403) {
    return new HomeAssistantError(
      "Home Assistant rejected the access token. " +
        "Create a new long-lived token and try again.",
    );
  }
  if (status === 404) {
    return new HomeAssistantError(
      "That address isn't a Home Assistant server. Use the base address, like https://abc.ui.nabu.casa.",
    );
  }
  return new HomeAssistantError(
    `Home Assistant returned an error (${status}).`,
  );
};

const send = async (
  url: string,
  init: RequestInit,
  fetchImpl: Fetcher,
): Promise<Response> => {
  try {
    return await fetchImpl(url, {
      ...init,
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof HomeAssistantError) throw error;
    if ((error as NodeJS.ErrnoException)?.code === "EHOMEHUBPRIVATE") {
      throw new HomeAssistantError(
        `That address points at a private network. ${UNREACHABLE_HINT}`,
      );
    }
    throw new HomeAssistantError(
      `Home Assistant did not answer. ${UNREACHABLE_HINT}`,
    );
  }
};

const trimEntity = (item: unknown): HomeAssistantEntitySummary[] => {
  if (!item || typeof item !== "object") return [];
  const entity = item as Record<string, unknown>;
  if (typeof entity.entity_id !== "string") return [];
  const attributes = (
    entity.attributes && typeof entity.attributes === "object" ?
      entity.attributes :
      {}
  ) as Record<string, unknown>;
  const pick = (key: string) =>
    typeof attributes[key] === "string" ?
      (attributes[key] as string) :
      undefined;
  const temperature = attributes.current_temperature;
  const domain = entity.entity_id.split(".")[0];
  const number = (key: string): Record<string, number> =>
    typeof attributes[key] === "number" &&
    Number.isFinite(attributes[key] as number) ?
      {[key]: attributes[key] as number} :
      {};
  // AU3-6: what a light or fan control needs (dimming, colour temperature,
  // speed), only for those domains.
  const controlAttributes =
    domain === "light" ?
      {
        ...number("brightness"),
        ...number("color_temp_kelvin"),
        ...number("min_color_temp_kelvin"),
        ...number("max_color_temp_kelvin"),
        ...(Array.isArray(attributes.supported_color_modes) &&
        attributes.supported_color_modes.length <= 20 &&
        attributes.supported_color_modes.every(
          (mode) => typeof mode === "string" && mode.length <= 40,
        ) ?
          {
            supported_color_modes:
              attributes.supported_color_modes as string[],
          } :
          {}),
      } :
      domain === "fan" ?
        {
          ...number("percentage"),
          ...number("percentage_step"),
          ...number("supported_features"),
        } :
        {};
  const changed =
    typeof entity.last_changed === "string" &&
    Number.isFinite(Date.parse(entity.last_changed)) ?
      entity.last_changed :
      undefined;
  return [
    {
      entity_id: entity.entity_id,
      state:
        typeof entity.state === "string" ?
          entity.state :
          String(entity.state ?? ""),
      attributes: {
        friendly_name: pick("friendly_name"),
        unit_of_measurement: pick("unit_of_measurement"),
        device_class: pick("device_class"),
        ...(typeof temperature === "number" && Number.isFinite(temperature) ?
          {current_temperature: temperature} :
          {}),
        ...(entity.entity_id.startsWith("scene.") &&
        Array.isArray(attributes.entity_id) ?
          sceneMembers(attributes.entity_id) :
          {}),
        ...controlAttributes,
      },
      ...(changed ? {last_changed: changed} : {}),
    },
  ];
};

export type HomeAssistantSnapshot = {
  entities: HomeAssistantEntitySummary[];
  /**
   * How many entities Home Assistant reported (AU-2: shown when the list is cut
   * off).
   */
  total: number;
  truncated: boolean;
};

/**
 * `GET /api/states`, trimmed to what HomeHub shows; at most MAX_ENTITIES are
 * kept.
 */
export const fetchHomeAssistantSnapshot = async (
  rawUrl: string,
  accessToken: string,
  {
    resolve = defaultResolver,
    fetchImpl = pinnedFetch(resolve),
  }: FetchOptions = {},
): Promise<HomeAssistantSnapshot> => {
  // Re-validate on every call: stored URLs predate validation, and DNS can
  // change.
  const base = await normalizeHomeAssistantUrl(rawUrl, resolve);
  const response = await send(
    `${base}/api/states`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    },
    fetchImpl,
  );
  if (!response.ok) throw answerError(response.status);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HomeAssistantError(
      "That address did not respond like Home Assistant. " +
                    "Check the URL.",
    );
  }
  if (!Array.isArray(body)) {
    throw new HomeAssistantError(
      "That address did not respond like Home Assistant. " +
                    "Check the URL.",
    );
  }
  return {
    entities: body.slice(0, MAX_ENTITIES).flatMap(trimEntity),
    total: body.length,
    truncated: body.length > MAX_ENTITIES,
  };
};

export const fetchHomeAssistantStates = async (
  rawUrl: string,
  accessToken: string,
  options: FetchOptions = {},
): Promise<HomeAssistantEntitySummary[]> =>
  (await fetchHomeAssistantSnapshot(rawUrl, accessToken, options)).entities;

/**
 * A Home Assistant entity id (`domain.object_id`), the only thing placed in a
 * state URL.
 */
const ENTITY_ID = /^[a-z_]{1,50}\.[a-z0-9_]{1,200}$/;

/**
 * Audit 3 HH-02: `GET /api/states/{entity_id}` for one entity, never cached, so
 * a command can be checked against what Home Assistant says right now. Null
 * when Home Assistant has no such entity (404). Same address checks, pinning,
 * timeout and size cap as the other requests.
 */
export const fetchHomeAssistantEntity = async (
  rawUrl: string,
  accessToken: string,
  entityId: string,
  {
    resolve = defaultResolver,
    fetchImpl = pinnedFetch(resolve),
  }: FetchOptions = {},
): Promise<HomeAssistantEntitySummary | null> => {
  if (!ENTITY_ID.test(entityId)) {
    throw new HomeAssistantError("That is not a Home Assistant entity.");
  }
  const base = await normalizeHomeAssistantUrl(rawUrl, resolve);
  const response = await send(
    `${base}/api/states/${entityId}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    },
    fetchImpl,
  );
  if (response.status === 404) return null;
  if (!response.ok) throw answerError(response.status);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HomeAssistantError(
      "That address did not respond like Home Assistant. " +
                    "Check the URL.",
    );
  }
  const [entity] = trimEntity(body);
  return entity && entity.entity_id === entityId ? entity : null;
};

/**
 * AU3-6: the only service data HomeHub ever sends, all with `turn_on`: a
 * light's brightness (1-100 %) and colour temperature (1000-20000 K), a fan's
 * speed (1-100 %). Checked again here, whatever the caller built.
 */
export type HomeAssistantServiceData = {
  brightness_pct?: number;
  color_temp_kelvin?: number;
  percentage?: number;
};

const intIn = (value: unknown, min: number, max: number) =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= min &&
  value <= max;

/** Whether service data is one HomeHub may send for this domain and service. */
export const serviceDataAllowed = (
  domain: string,
  service: string,
  data: unknown,
): boolean => {
  if (data === undefined) return true;
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const entries = Object.entries(data as Record<string, unknown>);
  if (entries.length === 0 || service !== "turn_on") return false;
  return entries.every(([key, value]) => {
    if (domain === "light" && key === "brightness_pct") {
      return intIn(value, 1, 100);
    }
    if (domain === "light" && key === "color_temp_kelvin") {
      return intIn(value, 1000, 20000);
    }
    if (domain === "fan" && key === "percentage") return intIn(value, 1, 100);
    return false;
  });
};

/**
 * AU-14: `POST /api/services/{domain}/{service}` for one entity. Callers pass
 * only what `controlService` (src/lib/automation/controls.ts) produced: lights,
 * fans and scenes, explicit on or off, and (AU3-6) the allowed service data.
 * Same address checks, pinning, timeout and size cap as the read.
 */
export const callHomeAssistantService = async (
  rawUrl: string,
  accessToken: string,
  call: {
    domain: "light" | "fan" | "scene";
    service: "turn_on" | "turn_off";
    entityId: string;
    data?: HomeAssistantServiceData;
  },
  {
    resolve = defaultResolver,
    fetchImpl = pinnedFetch(resolve),
  }: FetchOptions = {},
): Promise<void> => {
  if (
    !["light", "fan", "scene"].includes(call.domain) ||
    !["turn_on", "turn_off"].includes(call.service) ||
    !new RegExp(`^${call.domain}\\.[a-z0-9_]{1,200}$`).test(call.entityId) ||
    !serviceDataAllowed(call.domain, call.service, call.data)
  ) {
    throw new HomeAssistantError(
      "HomeHub can only switch lights, fans and scenes.",
    );
  }
  const base = await normalizeHomeAssistantUrl(rawUrl, resolve);
  const response = await send(
    `${base}/api/services/${call.domain}/${call.service}`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({entity_id: call.entityId, ...call.data}),
    },
    fetchImpl,
  );
  if (!response.ok) throw answerError(response.status);
};
