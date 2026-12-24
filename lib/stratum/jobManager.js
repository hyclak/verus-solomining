var events = require('events');
var crypto = require('crypto');
var bignum = require('bignum');
var util = require('./util.js');
var blockTemplate = require('./blockTemplate.js');
var logging = require('../modules/logging.js');
var vh = require('verushash');

// hash2b2 returns this (all 0xff) for a PBaaS solution whose pre-header hash doesn't
// match the header, i.e. a share that can never be a valid block.
var REJECTED_DIGEST = Buffer.alloc(32, 0xff);

// VerusHash for a header + solution buffer. hash2b2 picks 2.2 or 2.3 from the
// solution version (2.3 from version 9) and, for PBaaS, zeroes the merge-mined fields
// in place before hashing, so it gets a copy: the original still has to serialize
// into the block we submit.
function verusHash(headerSolnBuffer, solutionVersion) {
    var input = Buffer.from(headerSolnBuffer);
    if (solutionVersion >= 4) { return vh.hash2b2(input); }
    if (solutionVersion === 3) { return vh.hash2b1(input); }
    return vh.hash2b(input);
}
//Unique extranonce per subscriber
var ExtraNonceCounter = function (configInstanceId) {
    var instanceId = configInstanceId || crypto.randomBytes(4).readUInt32LE(0);
    var counter = instanceId << 27;
    this.next = function () {
        var extraNonce = util.packUInt32BE(Math.abs(counter++));
        return extraNonce.toString('hex');
    };
    this.size = 4; //bytes
};

//Unique job per new block template
var JobCounter = function ()
{
    var counter = 0x0000cccc;
    this.next = function () {
        counter++;
        if (counter % 0xffffffffff === 0) { counter = 1; }
        return this.cur();
    };
    this.cur = function () { return counter.toString(16); };
};
/**
 * Emits:
 * - newBlock(blockTemplate) - When a new block (previously unknown to the JobManager) is added, use this event to broadcast new jobs
 * - share(shareData, blockHex) - When a worker submits a share. It will have blockHex if a block was found,
 *   or mergedHex if it only won on a merge mined chain
 **/
var JobManager = module.exports = function JobManager(options)
{
    //private members
    var _this = this;
    var jobCounter = new JobCounter();
    var config = JSON.parse(process.env.config);
    const doLog = (severity, text, forkId="0") => { logging("JobManager", severity  , text, forkId); };
    const emitGrayLog = (text) => { doLog('gray', text); };
    const emitWarningLog = (text) => { doLog('warning', text); };
    const forkId = process.env.forkId;
    //public members
    this.extraNonceCounter = new ExtraNonceCounter(options.instanceId);
    this.currentJob;
    this.validJobs = {};
    this.updateCurrentJob = async function (rpcData) {
        var tmpBlockTemplate = new blockTemplate(
            jobCounter.next(),
            rpcData,
            _this.extraNoncePlaceholder,
            options.coin.reward,
            options.address,
            options.coin,
            options.pubkey
        );
        _this.currentJob = tmpBlockTemplate;
        _this.emit('updatedBlock', tmpBlockTemplate, true);
        _this.validJobs[tmpBlockTemplate.jobId] = tmpBlockTemplate;

    };
    //returns true if processed a new block
    this.processTemplate = async function (rpcData) {
        var tmpBlockTemplate = new blockTemplate(
            jobCounter.next(),
            rpcData,
            _this.extraNoncePlaceholder,
            options.coin.reward,
            options.address,
            options.coin,
            options.pubkey
        );
        
        var isNewDiff = typeof(_this.currentJob) === 'undefined';
        let newDiff = !this.currentJob || (rpcData.target !== _this.currentJob.rpcData.target);
        //console.log(newDiff);
        /* Block is new if A) its the first block we have seen so far or B) the blockhash is different and the
         block height is greater than the one we have */
        var isNewBlock = typeof(_this.currentJob) === 'undefined';
        let newBlock = !this.currentJob || (rpcData.height !== _this.currentJob.rpcData.height);

        if (!newBlock && newDiff) {
            if (typeof(_this.currentJob) !== 'undefined') {
                let targeta = bignum(_this.currentJob.rpcData.target, 16);
                let targetb = bignum(rpcData.target, 16);
                let diffa = parseFloat((algos.komodo.diff1 / targeta.toNumber()).toFixed(9));
                let diffb = parseFloat((algos.komodo.diff1 / targetb.toNumber()).toFixed(9));
                if ((process.env.forkId && process.env.forkId == '0') || (!process.env.forkId)) {
                    if (config.printNewWork === true) {
                        emitGrayLog(`The diff for block ${rpcData.height} has changed from: ${diffa} to ${diffb}`);
                    }
                }
            }
            this.updateCurrentJob(rpcData);
            return false;
        }
        if (!newBlock && _this.currentJob.rpcData.previousblockhash !== rpcData.previousblockhash) {
            newBlock = true;
            //If new block is outdated/out-of-sync than return
            if (rpcData.height < _this.currentJob.rpcData.height) { return false; }
        }
        if (!newBlock) {
            this.updateCurrentJob(rpcData);
            return false;
        }
        this.currentJob = tmpBlockTemplate;
        this.validJobs = {};
        _this.emit('newBlock', tmpBlockTemplate);
        this.validJobs[tmpBlockTemplate.jobId] = tmpBlockTemplate;

        this.target = bignum(rpcData.target, 16);
        this.difficulty = parseFloat((algos.komodo.diff1 / this.target.toNumber()).toFixed(9));
        const nethash = (givenDiff) => (((((givenDiff * Math.pow(2, 32)) / 60) / Math.pow(10, 9))).toFixed(2));
        const diffCalc = (hashrate) => util.getReadableHashRateString(hashrate);
        const vnethash = (givenDiff) => (nethash(givenDiff)*8.192).toFixed(2);
        if (!process.env.forkId || process.env.forkId === '0') {
            if (config.printCurrentDiff === true) {
                emitGrayLog(`The diff for block ${rpcData.height}: ${this.difficulty}`);
            };
	        if (config.printNethash === true && newBlock){
                emitWarningLog(`Base nethash for ${rpcData.height} is: ${diffCalc(vnethash(this.difficulty))}`);
                emitWarningLog(`Effective nethash for ${rpcData.height} is: ${diffCalc(nethash(this.difficulty))}`);
            };
        };
        return true;
    };
    this.processShare = function (jobId, previousDifficulty, difficulty, extraNonce1, extraNonce2, nTime, nonce, ipAddress, port, workerName, soln) {
        var shareError = function (error) {
            _this.emit('share', {
                job: jobId,
                ip: ipAddress,
                worker: workerName,
                difficulty: difficulty,
                error: error[1]
            });
            return {error: error, result: null};
        };
        var submitTime = Date.now() / 1000 | 0;
        var job = this.validJobs[jobId];
        if (typeof job === 'undefined' || job.jobId != jobId) {
            return shareError([21, 'job not found']);
        }
        if (nTime.length !== 8) {
            return shareError([20, 'incorrect size of ntime']);
        }
        var nTimeInt = parseInt(util.reverseBuffer(new Buffer.from(nTime, 'hex')).toString('hex'), 16);
	    if (Number.isNaN(nTimeInt)) {
	        // console.log('Invalid nTime: ', nTimeInt, nTime)
	        return shareError([20, 'invalid ntime'])
	    }
        if (nTimeInt < job.rpcData.curtime || nTimeInt > submitTime + 7200) {
            return shareError([20, 'ntime out of range']);
        }
        if (nonce.length !== 64) {
            return shareError([20, 'incorrect size of nonce']);
        }
        if (soln.length !== 2694) {
            return shareError([20, 'incorrect size of solution']);
        }
        // The miner has to keep the template's solution version (and descriptor
        // bytes); soln starts with the 3-byte compact size (fd4005).
        if (typeof job.rpcData.solution === 'string' &&
            soln.substr(6, 8).toLowerCase() !== job.rpcData.solution.substr(0, 8).toLowerCase()) {
            return shareError([20, 'invalid solution version ' + soln.substr(6, 8) +
                ', expected ' + job.rpcData.solution.substr(0, 8)]);
        }
        // From PBaaS on the header nonce is the daemon's, so the miner's work is told
        // apart by its extranonce in the tail of the solution.
        if (job.isPBaaS && soln.substr(-30).toLowerCase().indexOf(extraNonce1.toLowerCase()) < 0) {
            return shareError([20, 'invalid solution, pool nonce missing']);
        }
        // Keyed on the solution: from PBaaS on the nonce and extranonce2 can repeat
        // across different shares.
        if (!job.registerSubmit(nonce.toLowerCase(), soln.toLowerCase())) {
            return shareError([22, 'duplicate share']);
        }
        var extraNonce1Buffer = new Buffer.from(extraNonce1, 'hex');
        var extraNonce2Buffer = new Buffer.from(extraNonce2, 'hex');

        var headerBuffer = job.serializeHeader(nTime, nonce); // 144 bytes (doesn't contain soln)
        var headerSolnBuffer = new Buffer.concat([headerBuffer, new Buffer.from(soln, 'hex')]);
        var headerHash = verusHash(headerSolnBuffer, job.solutionVersion);
        if (headerHash.equals(REJECTED_DIGEST)) {
            return shareError([20, 'invalid solution, merged-mining header mismatch']);
        }
        var headerBigNum = bignum.fromBuffer(headerHash, {endian: 'little', size: 32});

        var blockHashInvalid;
        var blockHash;
        var blockHex;
        var mergedHash;
        var mergedHex;

        var shareDiff = (algos.komodo.diff1 / headerBigNum.toNumber());
        var blockDiffAdjusted = job.difficulty;
        //check if block candidate
        if (headerBigNum.le(job.target)) {
            blockHex = job.serializeBlock(headerBuffer, new Buffer.from(soln, 'hex')).toString('hex');
            blockHash = util.reverseBuffer(headerHash).toString('hex');
        } else if (headerBigNum.le(job.mergedTarget)) {
            mergedHex = job.serializeBlock(headerBuffer, new Buffer.from(soln, 'hex')).toString('hex');
            mergedHash = util.reverseBuffer(headerHash).toString('hex');
        } else {
            if (options.emitInvalidBlockHashes) {
                blockHashInvalid = util.reverseBuffer(headerHash).toString('hex');
            }
            //Check if share didn't reached the miner's difficulty)
            if (shareDiff / difficulty < 0.99) {

                //Check if share matched a previous difficulty from before a vardiff retarget
                if (previousDifficulty && shareDiff >= previousDifficulty) {
                    difficulty = previousDifficulty;
                } else {
                    return shareError([23, 'low difficulty share of ' + shareDiff]);
                }
            }
        }
        /*
        console.log('job: ' + jobId);
        console.log('ip: ' + ipAddress);
        console.log('port: ' + port);
        console.log('worker: ' + workerName);
        console.log('height: ' + job.rpcData.height);
        console.log('blockReward: ' + job.rpcData.reward);
        console.log('difficulty: ' + difficulty);
        console.log('shareDiff: ' + shareDiff.toFixed(8));
        console.log('blockDiff: ' + blockDiffAdjusted);
        console.log('blockDiffActual: ' + job.difficulty);
        console.log('blockHash: ' + blockHash);
        console.log('blockHashInvalid: ' + blockHashInvalid);
        */
        _this.emit('share', {
            job: jobId,
            ip: ipAddress,
            port: port,
            worker: workerName,
            height: job.rpcData.height,
            blockReward: job.rpcData.miner,
            difficulty: difficulty,
            shareDiff: shareDiff.toFixed(8),
            blockDiff: blockDiffAdjusted,
            blockDiffActual: job.difficulty,
            blockHash: blockHash,
            blockHashInvalid: blockHashInvalid,
            mergedHash: mergedHash
        }, blockHex, mergedHex);
        return {result: true, error: null, blockHash: blockHash};
    };
};

JobManager.prototype.__proto__ = events.EventEmitter.prototype;
