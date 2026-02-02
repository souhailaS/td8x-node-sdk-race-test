import { PerpetualDataHandler, IPerpetualManager__factory, ABK64x64ToFloat } from "@d8-x/d8x-node-sdk";
import { JsonRpcProvider } from "ethers";
import * as fs from "fs";
import * as path from "path";
import * as dotenv from "dotenv";

// Load environment variables from project root
dotenv.config({ path: path.resolve(__dirname, ".env") });

/**
 * Query pnlParticipantCashCC, defaultFundCashCC, and AMM margin (M1, M2, M3) for all perpetuals
 * for historical blocks.
 *
 * Usage:
 *   npx ts-node query_historical_pool_data.ts [POOL_SYMBOL] [POOL_ID]
 *
 * If POOL_SYMBOL is not provided, defaults to "PUSD"
 * If POOL_ID is not provided, defaults to 1
 */

const POOL_SYMBOL = process.argv[2] || "PUSD";
const POOL_ID = process.argv[3] ? parseInt(process.argv[3]) : 1;
const HOURS_BACK = 24;
const BLOCK_INTERVAL_HOURS = 0.25; // Query every 15 minutes

interface PerpetualAMMData {
  perpetualId: number;
  M1: number;  // AMM margin in Quote currency
  M2: number;  // AMM margin in Base currency
  M3: number;  // AMM margin in Quanto currency
}

interface HistoricalPoolData {
  blockNumber: number;
  timestamp: number;
  blockTime: string;
  poolId: number;
  poolSymbol: string;
  pnlParticipantCashCC: number;
  defaultFundCashCC: number;
  perpetuals: PerpetualAMMData[];
}

async function queryHistoricalPoolData() {
  const config = PerpetualDataHandler.readSDKConfig("base_sepolia");
  const provider = new JsonRpcProvider(config.nodeURL);
  // NodeSDKConfig uses `proxyAddr`, not `proxyAddress`
  const proxyContract = IPerpetualManager__factory.connect(config.proxyAddr, provider);

  // Get current block
  const currentBlock = await provider.getBlockNumber();
  const currentBlockData = await provider.getBlock(currentBlock);
  if (!currentBlockData) {
    throw new Error("Could not get current block data");
  }

  // First, get the pool data to find out how many perpetuals it has
  const currentPoolData = await proxyContract.getLiquidityPools(POOL_ID, POOL_ID);
  if (currentPoolData.length === 0) {
    throw new Error(`Pool ${POOL_ID} not found`);
  }
  const perpetualCount = Number(currentPoolData[0].iPerpetualCount);

  // Get all perpetual IDs for this pool
  const perpetualIds: number[] = [];
  for (let i = 0; i < perpetualCount; i++) {
    const perpId = await proxyContract.getPerpetualId(POOL_ID, i);
    perpetualIds.push(Number(perpId));
  }

  console.log(`\n=== Querying Historical Pool Data with AMM Margins ===`);
  console.log(`Pool Symbol: ${POOL_SYMBOL}`);
  console.log(`Pool ID: ${POOL_ID}`);
  console.log(`Perpetual Count: ${perpetualCount}`);
  console.log(`Perpetual IDs: ${perpetualIds.join(", ")}`);

  const currentTimestamp = currentBlockData.timestamp;

  // Estimate blocks per hour (Base Sepolia ~2s per block = ~1800 blocks/hour)
  const avgBlockTime = 2; // seconds
  const blocksPerHour = 3600 / avgBlockTime;
  const blockInterval = Math.floor(blocksPerHour * BLOCK_INTERVAL_HOURS);

  console.log(`Current Block: ${currentBlock}`);
  console.log(`Current Timestamp: ${new Date(Number(currentTimestamp) * 1000).toISOString()}`);
  console.log(`Querying last ${HOURS_BACK} hours`);
  console.log(`Block interval: ${blockInterval} blocks (~${BLOCK_INTERVAL_HOURS * 60} minutes)`);
  console.log(`\n`);

  const results: HistoricalPoolData[] = [];
  const totalQueries = Math.floor((HOURS_BACK * blocksPerHour) / blockInterval) + 1;

  // Query backwards from current block
  for (let i = 0; i < totalQueries; i++) {
    const targetBlock = currentBlock - (i * blockInterval);
    if (targetBlock < 1) break;

    try {
      const blockData = await provider.getBlock(targetBlock);
      if (!blockData) {
        console.log(`Skipping block ${targetBlock}: block not found`);
        continue;
      }

      const blockTimestamp = Number(blockData.timestamp);

      // Query pool data at this block
      const rawPools = await proxyContract.getLiquidityPools(POOL_ID, POOL_ID, {
        blockTag: targetBlock
      });

      if (rawPools.length === 0) {
        console.log(`Block ${targetBlock}: No pool data found`);
        continue;
      }

      const pool = rawPools[0];
      const pnlParticipantCashCC = ABK64x64ToFloat(BigInt(pool.fPnLparticipantsCashCC));
      const defaultFundCashCC = ABK64x64ToFloat(BigInt(pool.fDefaultFundCashCC));

      // Query AMM state for each perpetual
      const perpetualsData: PerpetualAMMData[] = [];
      for (const perpId of perpetualIds) {
        try {
          // Pass [0, 0] for index prices to use on-chain prices
          const ammState = await proxyContract.getAMMState(perpId, [0, 0], {
            blockTag: targetBlock
          });
          perpetualsData.push({
            perpetualId: perpId,
            M1: ABK64x64ToFloat(BigInt(ammState[2])),  // fPoolM1 - Quote currency
            M2: ABK64x64ToFloat(BigInt(ammState[3])),  // fPoolM2 - Base currency
            M3: ABK64x64ToFloat(BigInt(ammState[4])),  // fPoolM3 - Quanto currency
          });
        } catch (perpError: any) {
          console.log(`  Warning: Could not get AMM state for perpetual ${perpId}: ${perpError.message}`);
          perpetualsData.push({
            perpetualId: perpId,
            M1: 0,
            M2: 0,
            M3: 0,
          });
        }
      }

      const data: HistoricalPoolData = {
        blockNumber: targetBlock,
        timestamp: blockTimestamp,
        blockTime: new Date(blockTimestamp * 1000).toISOString(),
        poolId: Number(pool.id),
        poolSymbol: POOL_SYMBOL,
        pnlParticipantCashCC,
        defaultFundCashCC,
        perpetuals: perpetualsData,
      };

      results.push(data);

      console.log(`Block ${targetBlock} (${data.blockTime}):`);
      console.log(`  pnlParticipantCashCC: ${pnlParticipantCashCC.toFixed(2)}`);
      console.log(`  defaultFundCashCC: ${defaultFundCashCC.toFixed(2)}`);
      for (const perp of perpetualsData) {
        console.log(`  Perp ${perp.perpetualId}: M1=${perp.M1.toFixed(4)}, M2=${perp.M2.toFixed(4)}, M3=${perp.M3.toFixed(4)}`);
      }
      console.log(``);

    } catch (error: any) {
      console.error(`Error querying block ${targetBlock}:`, error.message);
      continue;
    }
  }

  // Sort by block number (oldest first)
  results.sort((a, b) => a.blockNumber - b.blockNumber);

  // Build CSV header dynamically based on perpetuals
  const baseHeaders = ["blockNumber", "timestamp", "blockTime", "poolId", "poolSymbol", "pnlParticipantCashCC", "defaultFundCashCC"];
  const perpHeaders: string[] = [];
  for (const perpId of perpetualIds) {
    perpHeaders.push(`perp_${perpId}_M1`, `perp_${perpId}_M2`, `perp_${perpId}_M3`);
  }
  const csvHeader = [...baseHeaders, ...perpHeaders].join(",") + "\n";

  // Build CSV rows
  const csvRows = results.map(r => {
    const baseValues = [
      r.blockNumber,
      r.timestamp,
      r.blockTime,
      r.poolId,
      r.poolSymbol,
      r.pnlParticipantCashCC,
      r.defaultFundCashCC,
    ];
    const perpValues: number[] = [];
    for (const perpId of perpetualIds) {
      const perp = r.perpetuals.find(p => p.perpetualId === perpId);
      if (perp) {
        perpValues.push(perp.M1, perp.M2, perp.M3);
      } else {
        perpValues.push(0, 0, 0);
      }
    }
    return [...baseValues, ...perpValues].join(",");
  }).join("\n");
  const csvContent = csvHeader + csvRows;

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const csvFilename = `historical_pool_data_${POOL_SYMBOL}_${timestamp}.csv`;
  fs.writeFileSync(csvFilename, csvContent);
  console.log(`\nSaved ${results.length} data points to: ${csvFilename}`);

  // Save JSON as well
  const jsonFilename = `historical_pool_data_${POOL_SYMBOL}_${timestamp}.json`;
  fs.writeFileSync(jsonFilename, JSON.stringify(results, null, 2));
  console.log(`Saved JSON to: ${jsonFilename}`);

  // Print summary
  console.log(`\n=== Summary ===`);
  console.log(`Total queries: ${results.length}`);
  console.log(`Perpetuals tracked: ${perpetualIds.join(", ")}`);
  if (results.length > 0) {
    const first = results[0];
    const last = results[results.length - 1];
    console.log(`First block: ${first.blockNumber} (${first.blockTime})`);
    console.log(`Last block: ${last.blockNumber} (${last.blockTime})`);
    console.log(`\nFirst values:`);
    console.log(`  pnlParticipantCashCC: ${first.pnlParticipantCashCC.toFixed(2)}`);
    console.log(`  defaultFundCashCC: ${first.defaultFundCashCC.toFixed(2)}`);
    for (const perp of first.perpetuals) {
      console.log(`  Perp ${perp.perpetualId}: M1=${perp.M1.toFixed(4)}, M2=${perp.M2.toFixed(4)}, M3=${perp.M3.toFixed(4)}`);
    }
    console.log(`\nLast values:`);
    console.log(`  pnlParticipantCashCC: ${last.pnlParticipantCashCC.toFixed(2)}`);
    console.log(`  defaultFundCashCC: ${last.defaultFundCashCC.toFixed(2)}`);
    for (const perp of last.perpetuals) {
      console.log(`  Perp ${perp.perpetualId}: M1=${perp.M1.toFixed(4)}, M2=${perp.M2.toFixed(4)}, M3=${perp.M3.toFixed(4)}`);
    }

    const pnlChange = last.pnlParticipantCashCC - first.pnlParticipantCashCC;
    const dfChange = last.defaultFundCashCC - first.defaultFundCashCC;
    console.log(`\nChanges over period:`);
    console.log(`  pnlParticipantCashCC: ${pnlChange >= 0 ? '+' : ''}${pnlChange.toFixed(2)}`);
    console.log(`  defaultFundCashCC: ${dfChange >= 0 ? '+' : ''}${dfChange.toFixed(2)}`);
  }
}

queryHistoricalPoolData().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
