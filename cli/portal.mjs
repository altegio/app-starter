import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { eventTypes } from '../src/state.ts';

const json = file => JSON.parse(readFileSync(file, 'utf8'));
const vectors = json(new URL('../test/vectors.json', import.meta.url));

async function download(path) {
  const response = await fetch('https://developer.alteg.io/' + path,
    { redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert(response.ok, `${path}: HTTP ${response.status}`);
  return response.text();
}

function checkFrame(article) {
  const frame = vectors.links.find(v => v.payload.startsWith('frame.'));
  assert(article.includes('`' + frame.payload + '`'), 'Frame signing input changed');
  // Compare literals only. Never run code fetched from the portal.
  const example = article.match(/```js [^\n]*check\.mjs[^\n]*\n([\s\S]*?)\n```/);
  assert(example, 'Missing check.mjs in app-screens.md');
  const [, code] = example;
  const time = code.match(/const T = (\d+);/)?.[1];
  const expression = code.match(/const LINK = ([^;]+);/)?.[1];
  assert(time && expression, 'Missing frame fixture');
  const link = expression.split(/\s+\+\s+/).map(part => {
    if (part === 'T') return time;
    assert(/^'[^']*'$/.test(part), 'Expected only literal strings in the frame fixture');
    return part.slice(1,-1);
  }).join('');
  assert.equal(link, frame.payload.slice(6) + '&signature=' + frame.signature, 'Frame link drift');
  assert.equal(code.match(/const SECRET =\s*'([^']+)';/)?.[1], vectors.webhooks[0].secret, 'Frame key drift');
}

function checkApi(api) {
  const resolve = value => value.$ref
    ? value.$ref.split('/').slice(1).reduce((obj, key) => obj[key], api) : value;
  function fields(schema, types) {
    const { properties, required } = resolve(schema);
    for (const [name, type] of Object.entries(types)) {
      assert(properties[name] && required.includes(name), `Missing required field ${name}`);
      assert.deepEqual(properties[name].type, type, `Unexpected type of ${name}`);
    }
    return properties;
  }
  function operation(path, method, params = []) {
    const op = api.paths[path]?.[method];
    assert.equal(op?.['x-altegio-status'], 'available', `${method} ${path}`);
    const query = (op.parameters ?? []).map(resolve).filter(p => p.in === 'query');
    for (const name of params) assert(query.some(p => p.name === name), `${path}: missing ${name}`);
    for (const p of query) assert(!p.required, `${path}: required query parameter ${p.name}`);
    return op;
  }
  const response = op => resolve(op.responses['200'].content['application/json'].schema);
  function installation(schema) {
    const props = fields(schema, {id:'integer', object:'string', marketplace_app_id:'integer',
      location_id:'integer', status:'string', installed_at:'string'});
    assert.deepEqual(props.object.enum, ['installation']);
    assert.deepEqual([...props.status.enum].sort(), ['active','frozen','pending']);
  }
  assert.equal(api.servers[0].url, 'https://api.alteg.io/api/v3');
  assert.equal(api.paths['/oauth/token'].servers[0].url, 'https://api.alteg.io');
  const token = operation('/oauth/token','post');
  const request = resolve(token.requestBody.content['application/x-www-form-urlencoded'].schema);
  const grant = request.oneOf.find(s => s.properties.grant_type.enum.includes('client_credentials'));
  assert.deepEqual(grant.required, ['grant_type']);
  for (const name of ['location_id','scope','resource']) assert(grant.properties[name], name);
  const auth = fields(response(token), {access_token:'string',token_type:'string',expires_in:'integer'});
  assert.deepEqual(auth.token_type.enum, ['Bearer']);
  const prefix = '/marketplace_apps/{marketplace_app_id}/installations';
  const single = operation(prefix+'/{location_id}', 'get');
  assert(single.responses['404'], 'Missing installation deletion response');
  installation(response(single));
  const listOp = operation(prefix, 'get', ['limit','cursor']);
  const limit = listOp.parameters.map(resolve).find(p => p.name === 'limit').schema;
  assert((limit.maximum ?? Infinity) >= 100 && (limit.minimum ?? 1) <= 100, 'Installation page size 100 no longer accepted');
  const list = response(listOp);
  const envelope = fields(list.allOf[0], {object:'string',has_more:'boolean',next_cursor:['string','null']});
  assert.deepEqual(envelope.object.enum, ['list']);
  installation(fields(list.allOf[1], {data:'array'}).data.items);
  fields(response(operation('/locations/{location_id}/clients', 'get', ['limit'])).allOf[1], {data:'array'});
  for (const type of eventTypes) {
    const post = api.webhooks[type]?.post;
    assert.equal(post?.['x-altegio-status'], 'available', type);
    const headers = post.parameters.map(resolve).filter(p => p.in === 'header').map(p => p.name);
    for (const h of ['webhook-id','webhook-timestamp','webhook-signature']) assert(headers.includes(h), h);
    const event = fields(post.requestBody.content['application/json'].schema,
      {type:'string',created_at:'string',data:'object'});
    assert.deepEqual([...event.type.enum].sort(), [...eventTypes].sort());
    fields(event.data, {marketplace_app_id:'integer',location_id:'integer'});
  }
}

const args = process.argv.slice(2);
assert(args.length === 0 || args.length === 2, 'Pass both app-screens.md and openapi.json, or neither');
checkFrame(args.length ? readFileSync(args[0],'utf8') : await download('en/developers/app-screens.md'));
console.log('Frame example matches the starter reference link.');
checkApi(args.length ? json(args[1]) : JSON.parse(await download('_bundle/en/b2b-v3/openapi.json')));
console.log('Token, installation, client probe and installation event contracts match.');
