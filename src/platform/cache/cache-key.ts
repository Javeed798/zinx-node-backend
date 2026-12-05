/** Builder: cache keys are assembled, not string-concatenated at the call site. */
export class CacheKeyBuilder {
  private readonly parts: string[] = ['znx'];

  namespace(name: string): this {
    this.parts.push(name);
    return this;
  }

  part(value: string): this {
    this.parts.push(value);
    return this;
  }

  build(): string {
    return this.parts.join(':');
  }
}
