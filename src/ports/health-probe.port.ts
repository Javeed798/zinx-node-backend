export type HealthProbeName = 'postgres' | 'redis';

export interface HealthProbe {
  readonly name: HealthProbeName;
  ping(): Promise<boolean>;
}
