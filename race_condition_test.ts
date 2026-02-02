import { MarketData, PerpetualDataHandler } from "@d8-x/d8x-node-sdk";
import { JsonRpcProvider } from "ethers";
import * as fs from "fs";

const CONCURRENCY = 100;
const OPS_PER_WORKER = 100;
const MAX_ROUNDS = 100;

async function main() {
  const config = PerpetualDataHandler.readSDKConfig("base_sepolia");
  const provider = new JsonRpcProvider(config.nodeURL);
  const md = new MarketData(config);
  await md.createProxyInstance(provider);

  const symbols = Array.from((md as any).symbolToPerpStaticInfo.keys());
  const errors: string[] = [];
  let csv = "round,success,failures,success_rate\n";
  let round = 0;
  let totalFailures = 0;

  console.log(`Testing for race conditions (max ${MAX_ROUNDS} rounds)...`);

  while (round < MAX_ROUNDS) {
    round++;
    let success = 0;
    let failures = 0;
    const workers: Promise<void>[] = [];

    // Refresh workers - clear the map to simulate race condition
    for (let i = 0; i < 10; i++) {
      workers.push((async () => {
        for (let j = 0; j < OPS_PER_WORKER; j++) {
          try {
            // Simulate the race: clear the map like _fillSymbolMaps does
            const map = (md as any).symbolToPerpStaticInfo;
            const backup = new Map(map);
            (md as any).symbolToPerpStaticInfo = new Map(); // CLEAR
            await new Promise(r => setTimeout(r, 1)); // small delay
            (md as any).symbolToPerpStaticInfo = backup; // restore
          } catch (e: any) {
            errors.push(`[refresh] ${e.message}`);
          }
        }
      })());
    }

    // Read workers
    for (let i = 0; i < CONCURRENCY - 10; i++) {
      workers.push((async () => {
        for (let j = 0; j < OPS_PER_WORKER; j++) {
          const symbol = symbols[Math.floor(Math.random() * symbols.length)];
          try {
            const info = (md as any).symbolToPerpStaticInfo?.get(symbol);
            if (info?.id) {
              success++;
            } else {
              failures++;
              errors.push(`[read] symbol=${symbol} info=${JSON.stringify(info)}`);
            }
          } catch (e: any) {
            failures++;
            errors.push(`[read] symbol=${symbol} error=${e.message}`);
          }
        }
      })());
    }

    await Promise.all(workers);
    totalFailures += failures;
    const total = success + failures;
    const rate = total > 0 ? (success / total * 100).toFixed(2) : "100.00";
    csv += `${round},${success},${failures},${rate}\n`;

    if (round % 10 === 0 || failures > 0) {
      console.log(`Round ${round}: ${success}/${total} (${rate}%) - Failures: ${failures}`);
    }

    if (failures > 0) break;
  }

  fs.writeFileSync("race_condition_results.csv", csv);
  fs.writeFileSync("race_condition_errors.txt", errors.join("\n"));

  console.log(`\nCompleted ${round} rounds`);
  console.log(`Total failures: ${totalFailures}`);
  if (totalFailures > 0) {
    console.log("RACE CONDITION DETECTED!");
  }
}

main().catch(console.error);
