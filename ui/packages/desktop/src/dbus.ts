/**
 * A small D-Bus client over the session bus's unix socket, enough for the desktop shell and its tests: method calls
 * and their replies, signals with match rules, objects served on a path, owned names. Values follow their signature:
 * numbers (`x`/`t` as `bigint`), strings, booleans, arrays, structs and dict entries as arrays, variants as
 * {@link Variant}. Little-endian, `EXTERNAL` authentication, no unix fd passing.
 */

import { createConnection, type Socket } from "node:net";

/** A variant value: its signature and the value. */
export class Variant {
  readonly signature: string;
  readonly value: unknown;
  constructor(signature: string, value: unknown) {
    this.signature = signature;
    this.value = value;
  }
}

/** An error reply (`org.freedesktop.DBus.Error.*`, a portal's, …). */
export class DBusError extends Error {
  override name = "DBusError";
  readonly type: string;
  constructor(type: string, message: string) {
    super(`${type}: ${message}`);
    this.type = type;
  }
}

/** A message as received. */
export interface Message {
  type: number;
  serial: number;
  path?: string;
  interface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  destination?: string;
  sender?: string;
  signature: string;
  body: unknown[];
}

const METHOD_CALL = 1;
const METHOD_RETURN = 2;
const ERROR = 3;
const SIGNAL = 4;
/** The NO_REPLY_EXPECTED flag. */
const NO_REPLY = 1;

const FIELD = {
  path: 1,
  interface: 2,
  member: 3,
  errorName: 4,
  replySerial: 5,
  destination: 6,
  sender: 7,
  signature: 8,
};
const FIELD_TYPES: Record<number, string> = { 1: "o", 2: "s", 3: "s", 4: "s", 5: "u", 6: "s", 7: "s", 8: "g" };

/** The single complete types of a signature. */
export function splitSignature(signature: string): string[] {
  const types: string[] = [];
  for (let at = 0; at < signature.length; ) {
    const end = completeType(signature, at);
    types.push(signature.slice(at, end));
    at = end;
  }
  return types;
}

/** The end of the single complete type starting at `at`. */
function completeType(signature: string, at: number): number {
  const code = signature[at];
  if (code === "a") return completeType(signature, at + 1);
  if (code === "(" || code === "{") {
    const close = code === "(" ? ")" : "}";
    let next = at + 1;
    while (signature[next] !== close) {
      if (next >= signature.length) throw new Error(`bad D-Bus signature ${signature}`);
      next = completeType(signature, next);
    }
    return next + 1;
  }
  if (code === undefined || !"ybnqiuxtdsogvh".includes(code)) throw new Error(`bad D-Bus signature ${signature}`);
  return at + 1;
}

function alignment(type: string): number {
  switch (type[0]) {
    case "y":
    case "g":
    case "v":
      return 1;
    case "n":
    case "q":
      return 2;
    case "x":
    case "t":
    case "d":
    case "(":
    case "{":
      return 8;
    default:
      return 4;
  }
}

/** Writes values into a growing buffer, aligned from its start. */
class Writer {
  #buffer = Buffer.alloc(256);
  length = 0;

  #room(bytes: number): void {
    if (this.length + bytes <= this.#buffer.length) return;
    const bigger = Buffer.alloc(Math.max(this.#buffer.length * 2, this.length + bytes));
    this.#buffer.copy(bigger, 0, 0, this.length);
    this.#buffer = bigger;
  }

  align(to: number): void {
    const padding = (to - (this.length % to)) % to;
    this.#room(padding);
    this.#buffer.fill(0, this.length, this.length + padding);
    this.length += padding;
  }

  #fixed(size: number, write: (buffer: Buffer, at: number) => void): void {
    this.align(size);
    this.#room(size);
    write(this.#buffer, this.length);
    this.length += size;
  }

  #string(text: string, lengthSize: 1 | 4): void {
    const bytes = Buffer.from(text, "utf8");
    if (lengthSize === 1) this.#fixed(1, (buffer, at) => buffer.writeUInt8(bytes.length, at));
    else this.#fixed(4, (buffer, at) => buffer.writeUInt32LE(bytes.length, at));
    this.#room(bytes.length + 1);
    bytes.copy(this.#buffer, this.length);
    this.#buffer[this.length + bytes.length] = 0;
    this.length += bytes.length + 1;
  }

  write(type: string, value: unknown): void {
    switch (type[0]) {
      case "y":
        this.#fixed(1, (buffer, at) => buffer.writeUInt8(Number(value), at));
        return;
      case "b":
        this.#fixed(4, (buffer, at) => buffer.writeUInt32LE(value ? 1 : 0, at));
        return;
      case "n":
        this.#fixed(2, (buffer, at) => buffer.writeInt16LE(Number(value), at));
        return;
      case "q":
        this.#fixed(2, (buffer, at) => buffer.writeUInt16LE(Number(value), at));
        return;
      case "i":
      case "h":
        this.#fixed(4, (buffer, at) => buffer.writeInt32LE(Number(value), at));
        return;
      case "u":
        this.#fixed(4, (buffer, at) => buffer.writeUInt32LE(Number(value), at));
        return;
      case "x":
        this.#fixed(8, (buffer, at) => buffer.writeBigInt64LE(BigInt(value as bigint | number), at));
        return;
      case "t":
        this.#fixed(8, (buffer, at) => buffer.writeBigUInt64LE(BigInt(value as bigint | number), at));
        return;
      case "d":
        this.#fixed(8, (buffer, at) => buffer.writeDoubleLE(Number(value), at));
        return;
      case "s":
      case "o":
        this.#string(String(value), 4);
        return;
      case "g":
        this.#string(String(value), 1);
        return;
      case "v": {
        const variant = value instanceof Variant ? value : guessVariant(value);
        this.#string(variant.signature, 1);
        this.write(variant.signature, variant.value);
        return;
      }
      case "(":
      case "{": {
        this.align(8);
        const members = splitSignature(type.slice(1, -1));
        const values = value as unknown[];
        for (const [index, member] of members.entries()) this.write(member, values[index]);
        return;
      }
      case "a": {
        const element = type.slice(1);
        this.align(4);
        const lengthAt = this.length;
        this.#fixed(4, () => {});
        this.align(alignment(element));
        const start = this.length;
        const items: unknown[] =
          element[0] === "{" && value instanceof Map ? [...value.entries()] : (value as unknown[]);
        for (const item of items) this.write(element, item);
        this.#buffer.writeUInt32LE(this.length - start, lengthAt);
        return;
      }
      default:
        throw new Error(`cannot write D-Bus type ${type}`);
    }
  }

  bytes(): Buffer {
    return this.#buffer.subarray(0, this.length);
  }
}

/** A variant for a plain JavaScript value: strings, booleans, integers, string arrays. */
function guessVariant(value: unknown): Variant {
  if (typeof value === "string") return new Variant("s", value);
  if (typeof value === "boolean") return new Variant("b", value);
  if (typeof value === "number") return new Variant(Number.isInteger(value) ? "i" : "d", value);
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return new Variant("as", value);
  throw new Error(`no D-Bus variant for ${JSON.stringify(value)}`);
}

/** Reads values from a message, aligned from the message's start. */
class Reader {
  readonly #buffer: Buffer;
  at: number;
  constructor(buffer: Buffer, at: number) {
    this.#buffer = buffer;
    this.at = at;
  }

  align(to: number): void {
    this.at += (to - (this.at % to)) % to;
  }

  #fixed<T>(size: number, read: (buffer: Buffer, at: number) => T): T {
    this.align(size);
    const value = read(this.#buffer, this.at);
    this.at += size;
    return value;
  }

  #string(lengthSize: 1 | 4): string {
    const length =
      lengthSize === 1
        ? this.#fixed(1, (buffer, at) => buffer.readUInt8(at))
        : this.#fixed(4, (buffer, at) => buffer.readUInt32LE(at));
    const text = this.#buffer.toString("utf8", this.at, this.at + length);
    this.at += length + 1;
    return text;
  }

  read(type: string): unknown {
    switch (type[0]) {
      case "y":
        return this.#fixed(1, (buffer, at) => buffer.readUInt8(at));
      case "b":
        return this.#fixed(4, (buffer, at) => buffer.readUInt32LE(at) !== 0);
      case "n":
        return this.#fixed(2, (buffer, at) => buffer.readInt16LE(at));
      case "q":
        return this.#fixed(2, (buffer, at) => buffer.readUInt16LE(at));
      case "i":
      case "h":
        return this.#fixed(4, (buffer, at) => buffer.readInt32LE(at));
      case "u":
        return this.#fixed(4, (buffer, at) => buffer.readUInt32LE(at));
      case "x":
        return this.#fixed(8, (buffer, at) => buffer.readBigInt64LE(at));
      case "t":
        return this.#fixed(8, (buffer, at) => buffer.readBigUInt64LE(at));
      case "d":
        return this.#fixed(8, (buffer, at) => buffer.readDoubleLE(at));
      case "s":
      case "o":
        return this.#string(4);
      case "g":
        return this.#string(1);
      case "v": {
        const signature = this.#string(1);
        return new Variant(signature, this.read(signature));
      }
      case "(":
      case "{": {
        this.align(8);
        return splitSignature(type.slice(1, -1)).map((member) => this.read(member));
      }
      case "a": {
        const element = type.slice(1);
        const length = this.#fixed(4, (buffer, at) => buffer.readUInt32LE(at));
        this.align(alignment(element));
        const end = this.at + length;
        const items: unknown[] = [];
        while (this.at < end) items.push(this.read(element));
        return element[0] === "{" ? new Map(items as [unknown, unknown][]) : items;
      }
      default:
        throw new Error(`cannot read D-Bus type ${type}`);
    }
  }
}

/** What a served method answers: its reply's signature and values. */
export interface Reply {
  signature: string;
  body: unknown[];
}

/** A method of a served object: throws a {@link DBusError} to answer an error. */
export type MethodHandler = (member: string, body: unknown[], message: Message) => Reply | Promise<Reply>;

/** The unix socket path of a bus address (`unix:path=…` or `unix:abstract=…`, the first of a `;` list). */
export function socketPath(address: string): string {
  for (const entry of address.split(";")) {
    if (!entry.startsWith("unix:")) continue;
    const pairs = new Map(
      entry
        .slice(5)
        .split(",")
        .map((pair) => {
          const equals = pair.indexOf("=");
          return [pair.slice(0, equals), decodeURIComponent(pair.slice(equals + 1))] as const;
        }),
    );
    const path = pairs.get("path");
    if (path !== undefined) return path;
    const abstract = pairs.get("abstract");
    if (abstract !== undefined) return `\0${abstract}`;
  }
  throw new Error(`no unix socket in the D-Bus address ${address}`);
}

/** A connection to a message bus. */
export class Bus {
  readonly #socket: Socket;
  #serial = 0;
  #received: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  readonly #waiting = new Map<number, { resolve(body: unknown[]): void; reject(error: Error): void }>();
  readonly #signals = new Set<(message: Message) => void>();
  readonly #objects = new Map<string, Map<string, MethodHandler>>();
  readonly #closed = new Set<() => void>();
  /** The unique name the bus gave this connection. */
  name = "";

  private constructor(socket: Socket) {
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => this.#receive(chunk));
    const gone = () => {
      for (const waiting of this.#waiting.values()) waiting.reject(new Error("the D-Bus connection closed"));
      this.#waiting.clear();
      for (const listener of this.#closed) listener();
      this.#closed.clear();
    };
    socket.on("close", gone);
    socket.on("error", () => socket.destroy());
  }

  /** Connects to `address` (default: `DBUS_SESSION_BUS_ADDRESS`), authenticates and says `Hello`. */
  static async connect(address = process.env.DBUS_SESSION_BUS_ADDRESS, timeoutMs = 5_000): Promise<Bus> {
    if (address === undefined || address === "") throw new Error("no session bus (DBUS_SESSION_BUS_ADDRESS is unset)");
    const socket = createConnection({ path: socketPath(address) });
    const timer = setTimeout(() => socket.destroy(new Error(`no answer from the bus at ${address}`)), timeoutMs);
    try {
      const connected = Promise.withResolvers<void>();
      socket.once("connect", () => connected.resolve());
      socket.once("error", connected.reject);
      await connected.promise;
      const uid = Buffer.from(String(process.getuid?.() ?? 0)).toString("hex");
      socket.write(`\0AUTH EXTERNAL ${uid}\r\n`);
      const authenticated = Promise.withResolvers<string>();
      let text = "";
      const data = (chunk: Buffer) => {
        text += chunk.toString("latin1");
        if (!text.includes("\r\n")) return;
        socket.off("data", data);
        authenticated.resolve(text);
      };
      socket.on("data", data);
      socket.once("close", () => authenticated.reject(new Error(`the bus at ${address} closed the connection`)));
      const answer = await authenticated.promise;
      if (!answer.startsWith("OK ")) throw new Error(`the bus at ${address} refused us: ${answer.trim()}`);
      socket.write("BEGIN\r\n");
      const bus = new Bus(socket);
      const [name] = await bus.call({
        destination: "org.freedesktop.DBus",
        path: "/org/freedesktop/DBus",
        interface: "org.freedesktop.DBus",
        member: "Hello",
      });
      bus.name = String(name);
      return bus;
    } catch (error) {
      socket.destroy();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Calls a method; resolves with its reply's values. */
  call(call: {
    destination: string;
    path: string;
    interface: string;
    member: string;
    signature?: string;
    body?: unknown[];
  }): Promise<unknown[]> {
    const serial = this.#send(METHOD_CALL, 0, call, call.signature ?? "", call.body ?? []);
    const { promise, resolve, reject } = Promise.withResolvers<unknown[]>();
    this.#waiting.set(serial, { resolve, reject });
    return promise;
  }

  /** Emits a signal. */
  emit(path: string, iface: string, member: string, signature = "", body: unknown[] = []): void {
    this.#send(SIGNAL, NO_REPLY, { path, interface: iface, member }, signature, body);
  }

  /** Hears the signals the bus routes here (`addMatch` them first); the returned function stops it. */
  onSignal(listener: (message: Message) => void): () => void {
    this.#signals.add(listener);
    return () => this.#signals.delete(listener);
  }

  /** Hears the connection close. */
  onClose(listener: () => void): void {
    this.#closed.add(listener);
  }

  /** Asks the bus for the signals matching `rule` (`type='signal',interface='…'`). */
  async addMatch(rule: string): Promise<void> {
    await this.#bus("AddMatch", "s", [rule]);
  }

  /** Whether a connection owns `name`. */
  async hasOwner(name: string): Promise<boolean> {
    const [owned] = await this.#bus("NameHasOwner", "s", [name]);
    return owned === true;
  }

  /** Owns `name` (replacing nobody, queued never); true when this connection is its primary owner now. */
  async requestName(name: string): Promise<boolean> {
    const [result] = await this.#bus("RequestName", "su", [name, 4]);
    return result === 1 || result === 4;
  }

  /** Serves `iface` on `path`: its method calls go to `handler`. */
  serve(path: string, iface: string, handler: MethodHandler): void {
    const interfaces = this.#objects.get(path) ?? new Map<string, MethodHandler>();
    interfaces.set(iface, handler);
    this.#objects.set(path, interfaces);
  }

  close(): void {
    this.#socket.end();
    this.#socket.destroy();
  }

  #bus(member: string, signature: string, body: unknown[]): Promise<unknown[]> {
    return this.call({
      destination: "org.freedesktop.DBus",
      path: "/org/freedesktop/DBus",
      interface: "org.freedesktop.DBus",
      member,
      signature,
      body,
    });
  }

  #send(
    type: number,
    flags: number,
    fields: {
      path?: string;
      interface?: string;
      member?: string;
      errorName?: string;
      replySerial?: number;
      destination?: string;
    },
    signature: string,
    body: unknown[],
  ): number {
    const serial = ++this.#serial;
    const payload = new Writer();
    for (const [index, type] of splitSignature(signature).entries()) payload.write(type, body[index]);
    const headerFields: [number, Variant][] = [];
    for (const [key, code] of Object.entries(FIELD)) {
      const value = key === "signature" ? (signature === "" ? undefined : signature) : Reflect.get(fields, key);
      if (value !== undefined) headerFields.push([code, new Variant(FIELD_TYPES[code] ?? "s", value)]);
    }
    const header = new Writer();
    header.write("y", "l".charCodeAt(0));
    header.write("y", type);
    header.write("y", flags);
    header.write("y", 1);
    header.write("u", payload.length);
    header.write("u", serial);
    header.write("a(yv)", headerFields);
    header.align(8);
    this.#socket.write(Buffer.concat([header.bytes(), payload.bytes()]));
    return serial;
  }

  #receive(chunk: Buffer): void {
    this.#received = this.#received.length === 0 ? chunk : Buffer.concat([this.#received, chunk]);
    while (this.#received.length >= 16) {
      const buffer = this.#received;
      if (buffer[0] !== "l".charCodeAt(0)) {
        this.#socket.destroy(new Error("big-endian D-Bus messages are not supported"));
        return;
      }
      const bodyLength = buffer.readUInt32LE(4);
      const fieldsLength = buffer.readUInt32LE(12);
      const headerEnd = 16 + fieldsLength + ((8 - ((16 + fieldsLength) % 8)) % 8);
      const total = headerEnd + bodyLength;
      if (buffer.length < total) return;
      const message = buffer.subarray(0, total);
      this.#received = buffer.subarray(total);
      this.#dispatch(parse(message, headerEnd));
    }
  }

  #dispatch(message: Message): void {
    if (message.type === METHOD_RETURN || message.type === ERROR) {
      const waiting = message.replySerial === undefined ? undefined : this.#waiting.get(message.replySerial);
      if (waiting === undefined || message.replySerial === undefined) return;
      this.#waiting.delete(message.replySerial);
      if (message.type === METHOD_RETURN) waiting.resolve(message.body);
      else waiting.reject(new DBusError(message.errorName ?? "error", String(message.body[0] ?? "")));
      return;
    }
    if (message.type === SIGNAL) {
      for (const listener of this.#signals) listener(message);
      return;
    }
    if (message.type === METHOD_CALL) void this.#answer(message);
  }

  async #answer(message: Message): Promise<void> {
    const reply = (type: number, fields: { errorName?: string }, signature: string, body: unknown[]) => {
      if (message.sender === undefined) return;
      this.#send(
        type,
        NO_REPLY,
        { ...fields, replySerial: message.serial, destination: message.sender },
        signature,
        body,
      );
    };
    const interfaces = this.#objects.get(message.path ?? "");
    if (message.interface === "org.freedesktop.DBus.Peer" && message.member === "Ping") {
      reply(METHOD_RETURN, {}, "", []);
      return;
    }
    const handler =
      message.interface === undefined ? [...(interfaces?.values() ?? [])][0] : interfaces?.get(message.interface);
    if (handler === undefined) {
      reply(ERROR, { errorName: "org.freedesktop.DBus.Error.UnknownMethod" }, "s", [
        `no ${message.interface}.${message.member} on ${message.path}`,
      ]);
      return;
    }
    try {
      const answer = await handler(message.member ?? "", message.body, message);
      reply(METHOD_RETURN, {}, answer.signature, answer.body);
    } catch (error) {
      const type = error instanceof DBusError ? error.type : "org.freedesktop.DBus.Error.Failed";
      reply(ERROR, { errorName: type }, "s", [error instanceof Error ? error.message : String(error)]);
    }
  }
}

/** A whole message (`headerEnd` where its body starts). */
function parse(buffer: Buffer, headerEnd: number): Message {
  const header = new Reader(buffer, 12);
  const fields = header.read("a(yv)") as [number, Variant][];
  const message: Message = { type: buffer.readUInt8(1), serial: buffer.readUInt32LE(8), signature: "", body: [] };
  for (const [code, variant] of fields) {
    const key = Object.entries(FIELD).find(([, value]) => value === code)?.[0];
    if (key !== undefined) Reflect.set(message, key, variant.value);
  }
  const body = new Reader(buffer, headerEnd);
  message.body = splitSignature(message.signature).map((type) => body.read(type));
  return message;
}
