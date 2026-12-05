export interface Mapper<TEntity, TRow> {
  toDomain(row: TRow): TEntity;
  toRow(entity: TEntity): TRow;
}
