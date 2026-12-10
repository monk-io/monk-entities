// Avro schema definitions the tests share.

export const V1 = '{"type":"record","name":"Event","namespace":"t","fields":[{"name":"id","type":"string"}]}';
/** V1 plus an optional field: BACKWARD compatible. */
export const V2 = '{"type":"record","name":"Event","namespace":"t","fields":[{"name":"id","type":"string"},{"name":"source","type":["null","string"],"default":null}]}';
/** V2 plus another optional field. */
export const V3 = '{"type":"record","name":"Event","namespace":"t","fields":[{"name":"id","type":"string"},{"name":"source","type":["null","string"],"default":null},{"name":"region","type":["null","string"],"default":null}]}';
/** V1 plus a required field: not BACKWARD compatible. */
export const BAD = '{"type":"record","name":"Event","namespace":"t","fields":[{"name":"id","type":"string"},{"name":"must","type":"string"}]}';
