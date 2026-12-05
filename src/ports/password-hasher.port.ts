export interface PasswordHasher {
  hash(plain: string): Promise<string>;
  verify(hash: string | null, plain: string): Promise<boolean>;
}
