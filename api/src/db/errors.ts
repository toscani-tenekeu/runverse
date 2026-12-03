/** An error whose message is meant for the person using the panel. */
export class DbError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export const fail = (message: string, status = 400): never => { throw new DbError(message, status); };
