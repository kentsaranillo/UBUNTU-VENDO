'use strict';

// Process-local change bus used by authenticated Server-Sent Event endpoints.
// Payloads contain no subscriber, ticket, or device data: they only tell an open
// screen which authorized JSON endpoint to refetch. This keeps one source of truth
// and prevents sensitive records from leaking through a broad event channel.
const { EventEmitter } = require('events');
const { localDateTimeStr } = require('./dates');

const bus = new EventEmitter();
bus.setMaxListeners(0); // every open admin window owns one listener per live screen

function publish(channel, source, detail) {
  bus.emit(channel, {
    source: String(source || 'system').slice(0, 80),
    detail: detail == null ? null : String(detail).slice(0, 160),
    at: localDateTimeStr(),
  });
}

module.exports = { bus, publish };
