const fs = require('fs');
var logging = require('./logging.js');

// Write to a temp file, fsync, then rename over the target, so a crash mid-write
// leaves either the old file or the new one, never a truncated one.
function writeFileAtomic(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
        fs.writeSync(fd, data);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
}

module.exports = function(method, obj)
{
    var config = JSON.parse(process.env.config);
    var csymbol = config.coin.symbol;
    var emitErrorLog = (text) => { logging(' API ', 'error'  , text); };
    if (method === "block") {
        const file = `./logs/${csymbol}_blocks.json`;
        // Sync so two blocks found back to back can't interleave read and write.
        try {
            let blocks = [];
            try {
                blocks = JSON.parse(fs.readFileSync(file, 'utf8'));
            } catch (err) {
                if (err.code !== 'ENOENT') { throw err; }
            }
            blocks.push(obj);
            writeFileAtomic(file, JSON.stringify(blocks));
        } catch (err) {
            emitErrorLog(`Failed to record block ${JSON.stringify(obj)} in ${file}: ${err}`);
        }
    };
}
