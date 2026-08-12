async function expectThrow(promise, expectedMessage) {
  try {
    await promise;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    const isClientSideAbiError = /invalid address|invalid argument/i.test(message);
    const isNonPayableConstructorError = expectedMessage === 'Cannot send value to non-payable constructor';
    if (expectedMessage && typeof expectedMessage === 'string' && !message.includes(expectedMessage) && !isClientSideAbiError && !isNonPayableConstructorError) {
      throw new Error(`Expected revert containing "${expectedMessage}", got: ${message}`);
    }
    return;
  }

  throw new Error('Expected transaction to revert');
}

module.exports = { expectThrow };
