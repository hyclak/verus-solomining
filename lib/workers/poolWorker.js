var Stratum = require('../stratum/index.js');
var algos = require('../stratum/algoProperties.js');
var logging = require('../modules/logging.js');

module.exports = function()
{
    var config = JSON.parse(process.env.config);
    var coin = config.coin.name;
    var forkId = process.env.forkId;
    let shareCount = {};
    var handlers = {
        share: () => {},
        diff: () => {}
    };

    // Estimated per-worker hashrate for the dashboard, derived from accepted
    // shares (using each share's assigned difficulty, not its measured
    // shareDiff, so a lucky/unlucky individual share does not skew the
    // estimate) over a rolling window - the same convention NOMP-family
    // pools use. Sent to the master on an interval; it has no visibility
    // into other forks' workers, so it is only this fork's contribution.
    //
    // Share difficulty here is relative to the komodo diff1 target
    // (0x0f0f...0f), so a difficulty-1 share takes 2^256 / diff1 (about 17)
    // hashes on average - not Bitcoin's 2^32, which overstated every worker
    // by ~2.5e8. For VerusHash one Sol is one hash, so this is H/s.
    var HASHRATE_WINDOW_SECONDS = 600;
    // Until a worker has been submitting for a full window, average over the
    // time it has been (at least this long, so the first share or two don't
    // give a wild figure), instead of under-reporting it for ten minutes.
    var HASHRATE_MIN_SECONDS = 60;
    var HASHES_PER_DIFF1 = Math.pow(2, 256) / algos.komodo.diff1;
    var shareHistory = {};
    var firstShareTime = {};

    function recordShareForHashrate(worker, difficulty) {
        var now = new Date().getTime();
        if (!shareHistory[worker] || shareHistory[worker].length === 0) {
            shareHistory[worker] = [];
            firstShareTime[worker] = now;
        }
        shareHistory[worker].push({ diff: difficulty, time: now });
    }

    function reportHashrates() {
        var now = new Date().getTime();
        var hashrates = {};
        Object.keys(shareHistory).forEach((worker) => {
            var entries = shareHistory[worker].filter((e) => now - e.time <= HASHRATE_WINDOW_SECONDS * 1000);
            if (entries.length === 0) {
                // Gone quiet for a whole window: forget it, so a reconnect
                // starts a fresh warm-up.
                delete shareHistory[worker];
                delete firstShareTime[worker];
                return;
            }
            shareHistory[worker] = entries;
            var diffSum = entries.reduce((sum, e) => sum + e.diff, 0);
            var seconds = Math.min(HASHRATE_WINDOW_SECONDS,
                Math.max(HASHRATE_MIN_SECONDS, (now - firstShareTime[worker]) / 1000));
            hashrates[worker] = (diffSum * HASHES_PER_DIFF1) / seconds;
        });
        process.send({type: 'hashrateUpdate', forkId: forkId, hashrates: hashrates});
    }
    setInterval(reportHashrates, 10000);
    var emitGrayLog    = (text, owner="PoolWorker") => { logging(owner, 'gray'  , text); };
    var emitErrorLog   = (text, owner="PoolWorker") => { logging(owner, 'error'  , text); };
    var emitSpecialLog = (text, owner="PoolWorker") => { logging(owner, 'special', text); };
    
    function authorizeFN(ip, port, workerName, password, callback) {
        emitSpecialLog(`Authorized ${workerName}@${ip}`); // password omitted from logs
        callback({
            error: null,
            authorized: true,
            disconnect: false
        });
    }

    var pool = Stratum.createPool(config, authorizeFN);
    pool.start();
    process.on('message', (message) => {
        switch(message.type){
            case 'blocknotify':
                pool.processBlockNotify(message.hash, 'blocknotify script');
                break;
        };
    });
    pool.on('share', (isValidShare, isValidBlock, data) => {
            if (isValidBlock) {
                emitSpecialLog(`Block found:${data.height} Hash:${data.blockHash} block Diff:${data.blockDiff} share Diff:${data.shareDiff} finder:${data.worker}`, "Blocks");
                var api = require('../modules/api.js');
                api('block', {
                    block: data.height,
                    finder: data.worker,
                    date: new Date().getTime()
                });
                while(shareCount[data.worker] > 0) { shareCount[data.worker]=0; };
            } else if (data.blockHash && isValidBlock === undefined) {
                emitErrorLog('We thought a block was found but it was rejected by the daemon');
            };
            if (isValidShare) {
                recordShareForHashrate(data.worker, data.difficulty);
                shareCount[data.worker] = (shareCount[data.worker]+1) || 1;
                if (config.printHighShares) {
                    var sdiff = data.shareDiff;
                    var bdiff = data.blockDiffActual;
                    sillyPercent = ((sdiff * 100) / bdiff); //percent is meaningless, but it makes us feel good to see on higher diff chains like KMD
                    if (sillyPercent > 100) { emitErrorLog(`Share was found with diff higher than 100%! ${sdiff}: (${sillyPercent.toFixed(0)}%)`); } else
                    if (sillyPercent > 75) { emitSpecialLog(`Share was found with diff higher than 75%! ${sdiff}: (${sillyPercent.toFixed(0)}%)`); } else
                    if (sillyPercent > 50) { emitSpecialLog(`Share was found with diff higher than 50%! ${sdiff}: (${sillyPercent.toFixed(0)}%)`); };
                };
                if (config.printShares) {
                    if (data.blockDiffActual > data.shareDiff) {
                        emitGrayLog(`${data.height} Share accepted - Block diff:${data.blockDiffActual} Share Diff:${data.shareDiff} (${sillyPercent.toFixed(2)} %) | ${data.worker} ${shareCount[data.worker]} shares`);
                    } else {
                        emitSpecialLog(`${data.height} Share accepted - Block diff:${data.blockDiffActual} Share Diff:${data.shareDiff} | ${shareCount[data.worker]} shares`);
                    }
                };
            };
        }).on('difficultyUpdate', (workerName, diff) => {
            if (config.printVarDiffAdjust) { emitSpecialLog(`Difficulty update workerName:${JSON.stringify(workerName)} to diff:${diff}`); };
            handlers.diff(workerName, diff);
        });
}
