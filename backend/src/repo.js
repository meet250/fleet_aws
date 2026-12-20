import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

// Single-table design. Keys:
//   TENANT / T#<id>        customer organisation
//   FLEET  / V#<id>        vehicle (latest state only; history belongs in S3, see README)
//   T#<id> / S#<id>        shipment, partitioned by tenant => tenant isolation is a key property
//   GSI1PK=SHIP, GSI1SK=createdAt   admin-wide shipment listing

export class Memory {
  constructor() { this.m = new Map(); }
  async put(i) { this.m.set(`${i.PK}|${i.SK}`, structuredClone(i)); }
  async get(PK, SK) { const v = this.m.get(`${PK}|${SK}`); return v ? structuredClone(v) : null; }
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
  async get(PK, SK) { return (await this.d.send(new GetCommand({ TableName: this.t, Key: { PK, SK } }))).Item ?? null; }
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
    return this.#all({ IndexName: 'GSI1', ScanIndexForward: false,
      KeyConditionExpression: 'GSI1PK = :t', ExpressionAttributeValues: { ':t': t } });
  }
}
