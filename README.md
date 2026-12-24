## Solomining for Verus (VRSC)
Fork of [TheComputerGenie/komodo-solomining](https://github.com/TheComputerGenie/komodo-solomining)
(itself forked from [aayanl/equihash-solomining](https://github.com/aayanl/equihash-solomining)),
adapted and validated for Verus (VRSC) specifically. See "Verus (VRSC) notes" below for what
changed and why. Upstream's own coins (KMD, PIRATE, TOKEL, VPRM) are untouched and unvalidated
here — this fork's focus is VRSC.
![](./Screenshot.png)
## The solo miner's solo pool
The objective is a "lightweight" pool that does what needs to be done.  
We're no longer calling this a "proxy", as that term was meant to bridge getwork and stratum and no client even has getwork anymore.  
This pool will **not** work for MCL (due to alternating blocks using CCs), to come later.  

## When all else fails: RTFM!

Requirements
------------
* Node.js 21.4 or later, with npm (`package.json` `engines`). Node 21 is end-of-life, so use a
  supported LTS release; this fork is tested on Node.js 22. Node 22 and 24 are both still in
  maintenance LTS.
* A C++ toolchain, `make`, Python 3 and the `libsodium` headers, to build the native modules
  (`verushash`, `bignum`)
* git
* A running coin daemon (`verusd` for VRSC) with RPC enabled

Install (Ubuntu/Debian)
-------------
Yes, this is "a lot" for beginners to understand; however, solo mining isn't meant to be easy. Copy/paste into terminal.
This installs Node.js from [NodeSource](https://github.com/nodesource/distributions):

```shell
NODE_MAJOR=22
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg git python3 build-essential libsodium-dev

sudo mkdir -p /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | sudo gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_$NODE_MAJOR.x nodistro main" | sudo tee /etc/apt/sources.list.d/nodesource.list

sudo apt-get update
sudo apt-get install nodejs -y

sudo npm install npm -g

git clone https://github.com/hyclak/verus-solomining
cd verus-solomining
npm install
```

Install (Fedora)
-------------
Fedora packages Node.js itself, so no extra repository is needed. On Fedora 44, `nodejs` is Node.js 22
(tested); `nodejs24` is also packaged if you want to try a newer release. Check the version before building:

```shell
sudo dnf install -y git gcc-c++ make python3 libsodium-devel nodejs npm
node --version    # must be v21.4 or later

git clone https://github.com/hyclak/verus-solomining
cd verus-solomining
npm install
```

Leave npm itself to dnf: `sudo npm install npm -g` would overwrite the Fedora package's files.
If the stratum port has to be reachable from other machines, open it in firewalld, for example
`sudo firewall-cmd --permanent --add-port=<port>/tcp && sudo firewall-cmd --reload`, using the
port from your config.

Configure
-------------
Go to config.json (or VRSC_config.json — see "Run" below) and change it to your setup.

Recommended diffs:
-------------
GPU: 300  
Minis: 3000  
Large ASICs: 30000  
Rentals: 1350000

Run
------------
```bash
node init.js          # uses config.json
node init.js VRSC     # uses VRSC_config.json instead
```
(`npm start`/`npm run startinstall` still work too, but only for the no-arg `config.json` case —
their `"$1"`-based arg passing can't actually reach `init.js` with a coin argument no matter how
you invoke npm; see "Verus (VRSC) notes" below.)

Update (normally)
-------------
```bash
git pull
```

Update (including any module changes)
-------------
```bash
git pull
npm ci
```
`npm ci` replaces `node_modules` with exactly the versions in `package-lock.json`. To move to
newer dependencies, update the lock file (`npm update`) and commit it.

Verus (VRSC) notes
------------
Fixes made in this fork to get VRSC working, for anyone adapting this to another coin:

* **`coins/VRSC.json` `peerMagic`**: don't take this from `pchMessageStart` in the daemon's
  `chainparams.cpp` source — Verus computes its actual runtime P2P magic dynamically
  (`ASSETCHAINS_MAGIC`, derived from the chain's name and total supply), and it doesn't match
  the static value in source. Get the real value from the daemon's own startup log
  (`>>>>>>>>>> VRSC: p2p.27485 rpc.27486 magic.XXXXXXXX ...`) and byte-reverse it — e.g.
  `magic.e2588aad` becomes `peerMagic: "ad8a58e2"`. It's a fixed property of the chain (derived
  from immutable name/supply), so it won't change across restarts or software upgrades.
* **`lib/stratum/transactions.js` `createGeneration`**: reads `vouts[i].valueZat` from the
  vout array (itself pulled from a `decoderawtransaction` call on the daemon's proposed
  coinbase, see `pool.js`'s `getRawTransaction`), but VRSC's `decoderawtransaction` returns
  `valueSat`, not `valueZat`. The missing field silently produced `NaN`, which threw a
  misleading "value has a fractional component" error deep in `bitgo-utxo-lib` (`NaN !== NaN`
  in JS satisfies that check same as a real fraction would). Changed to `valueSat`.
* **`init.js` coin-config selection**: read the CLI arg from `process.argv[3]`, but running
  `node init.js VRSC` (or via the `npm start`/`startinstall` scripts, which land a single arg
  at the same position) puts it at `process.argv[2]`. `argv[3]` was never populated, so
  `VRSC_config.json` (or any `<SYMBOL>_config.json`) could never actually be selected — it
  silently always fell back to the default `config.json`. Changed to `argv[2]`.
* **`lib/stratum/transactions.js` `createGeneration` cryptocondition vout**: VRSC coinbase
  transactions include a `"cryptocondition"`-type vout (its reserve-currency/feepool mechanism)
  alongside the miner payout. `createGeneration`'s `switch` on `scriptPubKey.type` had no case
  for `"cryptocondition"`, so it fell through to `default`, which rebuilds the output from
  `scriptPubKey.addresses[0]` as a plain P2PKH script — not meaningful for an
  `OP_CHECKCRYPTOCONDITION` output, since its semantics come from embedded condition data, not
  an address. Added an explicit case that reproduces `scriptPubKey.hex` verbatim instead: this is
  the daemon's own `getblocktemplate`-proposed coinbase, so the script it already decoded is by
  definition the consensus-valid one — nothing to rebuild. Untested against an actual non-zero
  cryptocondition payout (it's been `0` in testing so far), so still worth a first look if
  `submitblock` ever starts failing.

* **VerusHash share and block checks (VerusHash 2.3 / Verus v1.3)**: `jobManager.js` scored
  every share with `sha256d`, upstream's Equihash/Komodo block hash. For Verus that number
  has nothing to do with the miner's work, so real shares were rejected as low difficulty and
  a real block would almost never have been submitted. Shares are now hashed with
  `verushash-node`'s `hash2b2`, which picks VerusHash 2.2 or 2.3 from the solution version
  (2.3 from version 9, mandatory since 2026-12-04 19:00 UTC). It needs `libsodium` headers
  and a C++ toolchain to build.
* **PBaaS solutions (solution version 7+)**: the template's `solution` holds a hash of the
  header the daemon built, and VerusHash rejects a block whose header doesn't match it. So
  the job now carries the template's solution as the 9th `mining.notify` field (miners take
  the solution version and pre-header data from it), the header uses the daemon's `nonce`,
  and the coinbase is the daemon's `coinbasetxn` byte for byte instead of a rebuilt one.
  Shares must keep the template's solution version and carry the miner's extranonce1 in the
  solution tail, and duplicates are detected by solution.
  Checked against the chain: `hash2b2` reproduces the hashes of recent version-9 blocks, a
  block built by the bridge passes `getblocktemplate` proposal mode up to proof of work, and a
  Primo ARM Miner v1.1.1 test run had every share accepted at the port difficulty.

* **Merge mining (`"mergeMining": true`)**: each PBaaS chain's own daemon, started with `-gen=1
  -genproclimit=1`, offers its blocks to the VRSC daemon, which puts them in the template it
  gives the bridge. A hash that meets a side chain's target but not VRSC's is sent with
  `submitmergedblock`, and `verusd` passes it on. VRSC blocks go through `submitmergedblock`
  too, because `submitblock` never passes a win on to the side chains. If that call fails,
  isn't clearly accepted or takes over 5 seconds, the block is sent with `submitblock` as
  before, so a merge mining problem can't cost a VRSC block. The bridge only logs that a side
  chain win was queued. `verusd` prints whether the side chain accepted it (`Successfully
  submitted block to vDEX chain`).

Differences between this and Z-NOMP
------------
* This is meant for solo mining.
* There is no share-based pay system.
* No payments (coins go directly to the address in config).
* NO equihashverify - While this pool will work with rentals (NiceHash checked at the time of publishing), it is intended
for the true solo miner, who needs no such protection against fake shares.

Notes and known issues:
------------
* (N) VarDiff only waits 1/2 of `retargetTime` when miners first enter the pool in order to establish an initial stats set.

* (N) If the code looks like it has 9 styles of writing, that's because it does. It was a long journey from NOMP to here with
many hands in the jar and no "standard" of style. Over time, the base has become the spaghetti that NOMP was written to
avoid, and over time that will be changed.

* (N KI) Web pages use online resources for css and some of the js. These min files are "standard", used on countless sites,
can be checked at your discretion, and may or may not be localized at some future point.

* (N) There is no TLS or miner banning functionality, because I'm not sure I could ever be convinced of need for a solo setup.

License
-------
Released under the GNU General Public License 3
https://www.gnu.org/licenses/gpl-3.0.html

_Forked from [aayanl/equihash-solomining](https://github.com/aayanl/equihash-solomining), which is licensed under GNU GPL v2 and now redirects to [WaveringAna/equihash-solomining](https://github.com/WaveringAna/equihash-solomining)._
The original Z-NOMP install docs link is dead; see the [Z-NOMP repository](https://github.com/z-classic/z-nomp).
