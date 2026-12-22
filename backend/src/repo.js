import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, GetCommand, QueryCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { HttpError } from './errors.js';

// Single-table design. Keys:
//   TENANT / T#<id>      customer        FLEET / V#<id>   truck (LATEST state only; history lives in S3)
//   T#<id>  / S#<id>     shipment, partitioned by tenant => isolation is a key property
//   CONN    / C#<id>     live WebSocket connection (TTL-expired)
//   GSI1PK=SHIP, GSI1SK=createdAt    admin-wide shipment listing
// putCond = optimistic locking on `version`: two writers racing on one truck cannot silently overwrite each other.

export class Memory {
  constructor() { this.m = new Map(); }
  async put(i) { this.m.set(`${i.PK}|${i.SK}`, structuredClone(i)); }
  async putCond(i) {
    const k = `${i.PK}|${i.SK}`, expected = i.version || 0;
    if ((this.m.get(k)?.version || 0) !== expected) throw new HttpError(409, 'Item changed concurrently');
    this.m.set(k, { ...structuredClone(i), version: expected + 1 });
    return { ...i, version: expected + 1 };
  }
  async get(PK, SK) { const v = this.m.get(`${PK}|${SK}`); return v ? structuredClone(v) : null; }
  async delete(PK, SK) { this.m.delete(`${PK}|${SK}`); }
  async query(PK, prefix = '') {
    return [...this.m.values()].filter((i) => i.PK === PK && i.SK.startsWith(prefix)).map((x) => structuredClone(x))
      .sort((a, b) => a.SK.localeCompare(b.SK));
  }
  async byType(t) {
    return [...this.m.values()].filter((i) => i.GSI1PK === t).map((x) => structuredClone(x))
      .sort((a, b) => b.GSI1SK.localeCompare(a.GSI1SK));
  }
}

export class Dynamo {
  constructor(table, clientConfig = {}) {
    this.t = table;
    this.d = DynamoDBDocumentClient.from(new DynamoDBClient(clientConfig), { marshallOptions: { removeUndefinedValues: true } });
  }
  async put(Item) { await this.d.send(new PutCommand({ TableName: this.t, Item })); }
  async putCond(i) {
    const expected = i.version || 0;
    try {
      await this.d.send(new PutCommand({ TableName: this.t, Item: { ...i, version: expected + 1 },
        ConditionExpression: expected ? '#v = :e' : 'attribute_not_exists(#v)', ExpressionAttributeNames: { '#v': 'version' },
        ...(expected && { ExpressionAttributeValues: { ':e': expected } }) }));
    } catch (e) {
      if (e.name === 'ConditionalCheckFailedException') throw new HttpError(409, 'Item changed concurrently');
      throw e;
    }
    return { ...i, version: expected + 1 };
  }
  async get(PK, SK) { return (await this.d.send(new GetCommand({ TableName: this.t, Key: { PK, SK } }))).Item ?? null; }
  async delete(PK, SK) { await this.d.send(new DeleteCommand({ TableName: this.t, Key: { PK, SK } })); }
  async #all(params) {
    const out = []; let ExclusiveStartKey;
    do {
      const r = await this.d.send(new QueryCommand({ TableName: this.t, ExclusiveStartKey, ...params }));
      out.push(...r.Items); ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out;
  }
  query(PK, prefix = '') {
    return this.#all(prefix
      ? { KeyConditionExpression: 'PK = :p AND begins_with(SK, :s)', ExpressionAttributeValues: { ':p': PK, ':s': prefix } }
      : { KeyConditionExpression: 'PK = :p', ExpressionAttributeValues: { ':p': PK } });
  }
  byType(t) {
    return this.#all({ IndexName: 'GSI1', ScanIndexForward: false, KeyConditionExpression: 'GSI1PK = :t', ExpressionAttributeValues: { ':t': t } });
  }
}
