// Runs the real pool against a fake verusd and a fake miner, to check which RPC calls
// each kind of win makes. Only VerusHash is stubbed, so a test can choose a share's hash.
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { test, beforeEach, afterEach } = require('node:test');

function stub(file, exports) {
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
}

let shareHash;
const hash = () => Buffer.from(shareHash, 'hex').reverse();
stub(require.resolve('verushash'), { hash2b: hash, hash2b1: hash, hash2b2: hash });
// transactions.js loads init.js, which would start a whole bridge.
stub(path.resolve(__dirname, '../init.js'), {});

const Stratum = require('../lib/stratum/index.js');

const ADDRESS = 'RESWsMfWFvPGGUPGfGgXPgGKWeqVaAtUfy';
const VRSC_BITS = '1b0fffff';
const VRSC_TARGET = '0000000000' + '0fffff' + '0'.repeat(48);
const VDEX_BITS = '1b7fffff';
const VRSC_WIN = '00'.repeat(6) + '11'.repeat(26);
const VDEX_WIN = '00'.repeat(5) + '3f' + '11'.repeat(26);
const NO_WIN = '00'.repeat(4) + 'ff' + '11'.repeat(27);
const SOLUTION_VERSION = '09000000';
const QUEUED = { blockhash: VDEX_WIN, accepted: 'pbaas', pbaas_submissions: { vDEX: '00' } };
const ACCEPTED = { blockhash: VRSC_WIN, accepted: true, pbaas_submissions: { vDEX: '00' } };
const NO_ANSWER = Symbol('no answer');

let closers;

async function startPool({ mergeMining, mergeminebits = VDEX_BITS, answers = {} }) {
    const calls = [];
    const results = {
        validateaddress: { isvalid: true, address: ADDRESS },
        getdifficulty: 1,
        getinfo: { connections: 1, difficulty: 1 },
        getmininginfo: { networkhashps: 1 },
        decoderawtransaction: { vout: [] },
        getblocktemplate: {
            version: 65540,
            previousblockhash: 'aa'.repeat(32),
            finalsaplingroothash: 'bb'.repeat(32),
            solution: SOLUTION_VERSION + '0'.repeat(2680),
            transactions: [],
            coinbasetxn: { data: 'c0'.repeat(60), hash: 'cc'.repeat(32), coinbasevalue: 300000000 },
            target: VRSC_TARGET,
            bits: VRSC_BITS,
            mergeminebits,
            curtime: Math.floor(Date.now() / 1000) - 5,
            nonce: 'dd'.repeat(32),
            height: 100
        },
        submitblock: null,
        submitmergedblock: ACCEPTED,
        getblock: { hash: VRSC_WIN, height: 100, tx: ['ee'] },
        ...answers
    };
    const answer = ({ method, id }) => {
        const result = results[method];
        return result instanceof Error
            ? { id, result: null, error: { code: -1, message: result.message } }
            : { id, result, error: null };
    };
    const daemon = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) { body += chunk; }
        const request = JSON.parse(body);
        if (Array.isArray(request)) { return res.end(JSON.stringify(request.map(answer))); }
        if (/^submit/.test(request.method)) { calls.push(request); }
        if (results[request.method] === NO_ANSWER) { return; }
        res.end(JSON.stringify(answer(request)));
    });
    await new Promise((resolve) => daemon.listen(0, '127.0.0.1', resolve));

    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, resolve));
    const stratumPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    const config = {
        coin: { name: 'Verus', symbol: 'VRSC' },
        address: ADDRESS,
        minDiffAdjust: true,
        mergeMining,
        jobRebroadcastTimeout: 600,
        connectionTimeout: 600000,
        ports: { [stratumPort]: { diff: 1 } },
        daemons: [{ host: '127.0.0.1', port: daemon.address().port, user: 'u', password: 'p' }]
    };
    process.env.config = JSON.stringify(config);
    const pool = Stratum.createPool(config, (ip, port, worker, password, callback) => {
        callback({ error: null, authorized: true, disconnect: false });
    });
    const started = new Promise((resolve) => pool.once('started', resolve));
    pool.start();
    await started;

    const miner = net.connect(stratumPort, '127.0.0.1');
    closers.push(() => { miner.destroy(); daemon.closeAllConnections(); daemon.close(); });
    let extraNonce1, job, buffer = '';
    const ready = new Promise((resolve) => miner.on('data', (data) => {
        buffer += data;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        lines.map((line) => JSON.parse(line)).forEach((message) => {
            if (message.id === 1) { extraNonce1 = message.result[1]; }
            if (message.method === 'mining.notify') { job = message.params; }
        });
        if (extraNonce1 && job) { resolve(); }
    }));
    miner.write(JSON.stringify({ id: 1, method: 'mining.subscribe', params: [] }) + '\n');
    miner.write(JSON.stringify({ id: 2, method: 'mining.authorize', params: [ADDRESS + '.rig', 'x'] }) + '\n');
    await ready;

    let salt = 0;
    const mine = (blockHash) => {
        shareHash = blockHash;
        const tail = (extraNonce1 + (salt++).toString(16).padStart(4, '0')).padEnd(30, '0');
        const solution = 'fd4005' + SOLUTION_VERSION + '0'.repeat(2688 - 8 - 30) + tail;
        const share = new Promise((resolve) => {
            pool.once('share', (isValidShare, isValidBlock, data) => resolve({ isValidShare, isValidBlock, data }));
        });
        miner.write(JSON.stringify({
            id: 3, method: 'mining.submit',
            params: [ADDRESS + '.rig', job[0], job[5], '0'.repeat(56), solution]
        }) + '\n');
        return share;
    };
    const methods = () => calls.map((call) => call.method);
    return { mine, calls, methods };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

beforeEach(() => { closers = []; });
afterEach(() => closers.forEach((close) => close()));

test('a vDEX-only win is submitted for merge mining and is not counted as a VRSC block', async () => {
    const { mine, methods } = await startPool({ mergeMining: true, answers: { submitmergedblock: QUEUED } });
    const share = await mine(VDEX_WIN);
    await settle();
    assert.deepStrictEqual(methods(), ['submitmergedblock']);
    assert.strictEqual(share.isValidShare, true);
    assert.strictEqual(share.isValidBlock, false);
    assert.strictEqual(share.data.blockHash, undefined);
    assert.strictEqual(share.data.mergedHash, VDEX_WIN);
});

test('a share that wins on neither chain is not submitted', async () => {
    const { mine, methods } = await startPool({ mergeMining: true });
    const share = await mine(NO_WIN);
    await settle();
    assert.strictEqual(share.isValidShare, true);
    assert.deepStrictEqual(methods(), []);
});

test('an accepted VRSC win is submitted once, as a merged block', async () => {
    const { mine, methods } = await startPool({ mergeMining: true });
    const share = await mine(VRSC_WIN);
    assert.strictEqual(share.isValidBlock, true);
    assert.strictEqual(share.data.blockHash, VRSC_WIN);
    assert.deepStrictEqual(methods(), ['submitmergedblock']);
});

for (const [name, submitmergedblock] of [
    ['errors', new Error('Method not found')],
    ['rejects the block', { rejected: 'inconclusive' }],
    ['answers with a string', 'duplicate'],
    ['only queues it for the side chains', QUEUED],
    ['never answers', NO_ANSWER]
]) {
    test(`a VRSC win falls back to submitblock when submitmergedblock ${name}`, async () => {
        const { mine, calls, methods } = await startPool({ mergeMining: true, answers: { submitmergedblock } });
        const share = await mine(VRSC_WIN);
        assert.strictEqual(share.isValidBlock, true);
        assert.deepStrictEqual(methods(), ['submitmergedblock', 'submitblock']);
        assert.deepStrictEqual(calls[1].params, calls[0].params);
    });
}

test('a VRSC win still counts when the fallback finds the block already there', async () => {
    const { mine } = await startPool({
        mergeMining: true,
        answers: { submitmergedblock: new Error('lost the reply'), submitblock: 'duplicate' }
    });
    assert.strictEqual((await mine(VRSC_WIN)).isValidBlock, true);
});

test('the bridge keeps running when a failed vDEX submission comes before a VRSC win', async () => {
    const { mine, methods } = await startPool({
        mergeMining: true, answers: { submitmergedblock: new Error('vDEX is down') }
    });
    await mine(VDEX_WIN);
    assert.strictEqual((await mine(VRSC_WIN)).isValidBlock, true);
    assert.deepStrictEqual(methods(), ['submitmergedblock', 'submitmergedblock', 'submitblock']);
});

test('a block the daemon does not have is not counted', async () => {
    const { mine } = await startPool({ mergeMining: true, answers: { getblock: new Error('Block not found') } });
    assert.strictEqual((await mine(VRSC_WIN)).isValidBlock, false);
});

test('with merge mining off, VRSC wins use submitblock and vDEX wins are ignored', async () => {
    const { mine, methods } = await startPool({ mergeMining: undefined });
    await mine(VDEX_WIN);
    assert.strictEqual((await mine(VRSC_WIN)).isValidBlock, true);
    assert.deepStrictEqual(methods(), ['submitblock']);
});

for (const [name, mergeminebits] of [['missing', null], ['zero', '00000000'], ['harder than VRSC', '1a0fffff']]) {
    test(`only VRSC wins are submitted when mergeminebits is ${name}`, async () => {
        const { mine, methods } = await startPool({ mergeMining: true, mergeminebits });
        await mine(VDEX_WIN);
        await mine(VRSC_WIN);
        assert.deepStrictEqual(methods(), ['submitmergedblock']);
    });
}
