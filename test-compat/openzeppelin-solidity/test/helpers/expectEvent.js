async function inLogs(logs, eventName) {
  const event = logs.find(log => log.event === eventName);
  if (!event) {
    throw new Error(`No event named ${eventName} found`);
  }
  return event;
}

module.exports = { inLogs };
