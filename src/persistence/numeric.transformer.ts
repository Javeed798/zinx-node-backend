import type { ValueTransformer } from 'typeorm';

/** Postgres `numeric` arrives as a string (to keep precision); quantities and money here fit a double. */
export const numeric: ValueTransformer = {
  to: (value: number | null | undefined) => value,
  from: (value: string | null) => (value === null || value === undefined ? value : Number(value)),
};
