/**
 * Prototype: a named SQL statement is cloned with fresh parameters.
 * Callers never concatenate user input into the statement text.
 */
export class SqlQuery {
  constructor(
    readonly text: string,
    readonly params: readonly unknown[] = [],
  ) {}

  clone(params: readonly unknown[]): SqlQuery {
    return new SqlQuery(this.text, params);
  }
}
