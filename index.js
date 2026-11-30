const process = require('node:process');
const EventEmitter = require('node:events');
const { randomUUID: uuidv4 } = require('node:crypto');

const { isObject, isEmpty } = require('tm-is');

/**
 * @typedef {typeof import('child_process').fork} ChildProcess
 * @typedef {typeof import('process')} Process
 *
 * @typedef {'request'|'response'|'event'|'task'|'message'} IPCMessageType
 *
 * @typedef {Object} IPCMessageHeader Fork IPC message header.
 * @property {string} [id] Request id(for requests/responses match).
 * @property {string} cmd Command name.
 * @property {number} type Message type number representation.
 *
 * @typedef {Object} IPCMessage Fork IPC message.
 * @property {IPCMessageHeader} header Message header.
 * @property {*} [payload] Message payload.
 *
 * @typedef {Object} ForkIPCBusOptions
 * @property {number} [reqTimeout] Request timeout in msec(Default 5000).
 * @property {Process|ChildProcess} [process] Process to communicate with(Default global process).
 */

/**
 * Each message is an object with the following structure:
 * { header: { [id: string], cmd: string, type: number }, [payload] }
 * id, payload are required fields only for several types of messages.
 * id fielad is required for requests/response communication.
 * TYPES array maps text type representation to a number by array index:
 * 0 - request, 1 - response, etc.
 * @type {IPCMessageType[]}
 */
const TYPES = [
  'request', 'response', 'event', 'task', 'message',
];

const DEF_REQ_TIMEOUT = 5000;

const REQUESTS = Symbol('Key for requests array');
const MSG_HANDLER = Symbol('Process messages handler');

/** Fork IPC(inter process communication) bus class */
module.exports = class FORK_IPC_BUS extends EventEmitter {
  /** @param {ForkIPCBusOptions} [options] Options object */
  constructor(options) {
    super();
    const opts = options || {};

    this[REQUESTS] = [];
    this.reqTimeout = opts.reqTimeout || DEF_REQ_TIMEOUT;
    this[MSG_HANDLER] = (msg) => this.messageHandler(msg);
    this.process = opts.process || process;
    this.process.on('message', this[MSG_HANDLER]);
  }

  /**
   * Validates Fork IPC message.
   * @param {any} [msg] Message object to validate.
   * @returns {boolean} False in case message validation failed, true otherwise.
   */
  static validateMessage(msg) {
    if (!isObject(msg) || !isObject(msg.header)) {
      return false;
    }
    const { header } = msg;
    if (isEmpty(header.cmd) || isEmpty(header.type) || isEmpty(TYPES[header.type])) {
      return false;
    }

    const type = TYPES[header.type];
    switch (type) {
      case 'request':
      case 'response':
        return !isEmpty(header.id);
      default: return TYPES.includes(type);
    }
  }

  /**
   * Cleans up all bus data, timeouts, etc.
   * @returns {void}
   */
  destroy() {
    // Clean up pending requests.
    this[REQUESTS].forEach((reqItm) => {
      clearTimeout(reqItm.timeout);
      reqItm.reject(new Error('Request canceled!'));
    });
    this[REQUESTS] = [];
    // Clean up process and it's event listeners.
    if (this.process) { // Check whether process still exist.
      this.process.removeListener('message', this[MSG_HANDLER]);
    }
    this[MSG_HANDLER] = null;
    this.process = null;
  }

  /**
   * Sends message through IPC.
   * @param {IPCMessage} data Message data.
   * @returns {void}
   */
  send(data) {
    this.process.send(data);
  }

  /**
   * Responds on pending requests(end up request promise).
   * @param {string} id Request unique id.
   * @param {string} method resolve/reject method to end up pending request promise.
   * @param {*} result Request results.
   * @returns {void}
   */
  respondOnRequest(id, method, result) {
    const reqIndex = this[REQUESTS].findIndex((itm) => itm.id === id);
    if (reqIndex === -1) return;
    const [request] = this[REQUESTS].splice(reqIndex, 1);
    clearTimeout(request.timeout);
    request[method](result);
  }

  /**
   * Handles incoming messages.
   * @param {any} msg Incoming message.
   * @returns {void}
   */
  messageHandler(msg) {
    if (!FORK_IPC_BUS.validateMessage(msg)) {
      this.emit('invalidMessage', msg);
      return;
    }
    const { header, payload } = msg;
    const type = TYPES[header.type];
    this.emit(type, msg);
    if (type === 'response') {
      this.respondOnRequest(header.id, 'resolve', payload);
    }
  }

  /**
   * Adds timeout for request.
   * @param {string} id Request id.
   * @param {string} cmd Request command/name.
   * @param {number} [reqTimeout] Optional request timeout in msecs(default to instance timeout).
   * @returns {Timeout} Timeout object.
   */
  setRequestTimeout(id, cmd, reqTimeout) {
    let requestTimeout = this.reqTimeout;
    if (Number.isFinite(reqTimeout)) {
      requestTimeout = reqTimeout;
    }

    return setTimeout(() => {
      this.respondOnRequest(id, 'reject', new Error(`Request '${cmd}' timeout!`));
    }, requestTimeout);
  }

  /**
   * Sends a request through IPC channel.
   * @param {string} cmd Request command.
   * @param {*} [reqPayload] Request data, empty object as default.
   * @param {number} [reqTimeout] Timeout in msecs for the request.
   * @returns {Promise<any>} Promise which resolves after getting a response on the request.
   */
  request(cmd, reqPayload, reqTimeout) {
    const id = uuidv4();
    const header = { id, cmd, type: 0 };
    return new Promise((resolve, reject) => {
      const timeout = this.setRequestTimeout(id, cmd, reqTimeout);
      this[REQUESTS].push({
        id, resolve, reject, timeout,
      });
      try {
        this.send({
          header,
          payload: reqPayload === undefined ? {} : reqPayload,
        });
      } catch (err) {
        this.respondOnRequest(id, 'reject', err);
      }
    });
  }

  /**
   * Answers on the corresponding request.
   * @param {string} id Request id.
   * @param {string} cmd Request command.
   * @param {*} [respPayload] Response data to send in response message(empty object as default).
   * @returns {void}
   */
  response(id, cmd, respPayload) {
    const header = { id, cmd, type: 1 };
    this.send({
      header,
      payload: respPayload === undefined ? {} : respPayload,
    });
  }

  /**
   * Sends an event message.
   * @param {string} cmd Event command.
   * @param {*} [evtPayload] Event data if needed(empty object as default).
   * @returns {void}
   */
  event(cmd, evtPayload) {
    const header = { cmd, type: 2 };
    this.send({
      header,
      payload: evtPayload === undefined ? {} : evtPayload,
    });
  }

  /**
   * Sends a task message.
   * @param {string} cmd Task command.
   * @param {*} [tskPayload] Optional task data if needed(empty object as default).
   * @returns {void}
   */
  task(cmd, tskPayload) {
    const header = { cmd, type: 3 };
    this.send({
      header,
      payload: tskPayload === undefined ? {} : tskPayload,
    });
  }

  /**
   * Sends a text message.
   * @param {string} payload Message text
   * @returns {void}
   */
  message(payload) {
    const header = { cmd: 'message', type: 4 };
    this.send({ header, payload });
  }
};
