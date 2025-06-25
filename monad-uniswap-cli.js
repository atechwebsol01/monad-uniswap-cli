#!/usr/bin/env node

const { Command } = require('commander');
const ethers = require('ethers');
const fs = require('fs');
const path = require('path');
const chalk = require('chalk');
const figlet = require('figlet');
const ora = require('ora');
const axios = require('axios');
const { spawn } = require('child_process');
const os = require('os');

// =================== CONFIGURATION ===================
const WALLETS_PER_GROUP = 4; // Change this to 5 to have 5 wallets per terminal
const SWAPS_PER_WALLET = 1000;  // Number of swaps each wallet will perform
const MIN_AMOUNT = 0.009;       // Minimum MON amount per swap
const MAX_AMOUNT = 0.01;        // Maximum MON amount per swap
const SLIPPAGE = 1;            // Slippage tolerance

// Error handling and retry configuration
const MAX_RETRIES = 1;          // Maximum retries per operation
const RETRY_DELAY_BASE = 2000;  // Base delay between retries (ms)
const WALLET_FAILURE_THRESHOLD = 999; // Skip wallet after this many consecutive failures
const WALLET_COOLDOWN_ROUNDS = 0;   // Rounds to wait before retrying failed wallet
const TRANSACTION_TIMEOUT = 30000;  // 30 seconds timeout for tx confirmation
// =====================================================

// Configuration
const MONAD_TESTNET_RPC = 'https://testnet-rpc.monad.xyz';
const CHAIN_ID = 10143;
const UNISWAP_ROUTER = '0xfb8e1c3b833f9e67a71c859a132cf783b645e436'; // UniswapV2Router02 on Monad Testnet
const UNISWAP_FACTORY = '0x733e88f248b742db6c14c0b1713af5ad7fdd59d0';
const WRAPPED_MONAD = '0x760AfE86e5de5fa0Ee542fc7B7B713e1c5425701'; // WMON
const GAS_LIMIT = 150000;
const GAS_PRICE = ethers.utils.parseUnits('50', 'gwei');

// Track active spinners to ensure they're all stopped
let activeSpinners = [];

function createSpinner(text) {
  const spinner = ora(text).start();
  activeSpinners.push(spinner);
  return spinner;
}

function stopAllSpinners() {
  for (const spinner of activeSpinners) {
    if (spinner.isSpinning) {
      spinner.stop();
    }
  }
  activeSpinners = [];
}

// Test tokens on Monad Testnet
const TOKENS = {
  'USDC': {
    address: '0xf817257fed379853cDe0fa4F97AB987181B1E5Ea',
    decimals: 6
  },
  'USDT': {
    address: '0x88b8E2161DEDC77EF4ab7585569D2415a1C1055D',
    decimals: 6
  },
  'WBTC': {
    address: '0xcf5a6076cfa32686c0Df13aBaDa2b40dec133F1d',
    decimals: 8
  },
  'WETH': {
    address: '0xB5a30b0FDc5EA94A52fDc42e3E9760Cb8449Fb37',
    decimals: 18
  },
  'WSOL': {
    address: '0x5387C85A4965769f6B0Df430638a1388493486F1',
    decimals: 9
  }
};

// Token discovery cache
let discoveredTokens = {};

// Wallet failure tracking
let walletFailures = {};

// ABI for ERC20 tokens
const ERC20_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)'
];

// ABI for Uniswap Router
const ROUTER_ABI = [
  'function getAmountsOut(uint amountIn, address[] memory path) public view returns (uint[] memory amounts)',
  'function swapExactETHForTokens(uint amountOutMin, address[] calldata path, address to, uint deadline) external payable returns (uint[] memory amounts)',
  'function swapExactTokensForETH(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline) external returns (uint[] memory amounts)',
  'function swapExactTokensForTokens(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline) external returns (uint[] memory amounts)',
  'function addLiquidity(address tokenA, address tokenB, uint amountADesired, uint amountBDesired, uint amountAMin, uint amountBMin, address to, uint deadline) external returns (uint amountA, uint amountB, uint liquidity)',
  'function addLiquidityETH(address token, uint amountTokenDesired, uint amountTokenMin, uint amountETHMin, address to, uint deadline) external payable returns (uint amountToken, uint amountETH, uint liquidity)'
];

// ABI for Uniswap Factory
const FACTORY_ABI = [
  'function getPair(address tokenA, address tokenB) view returns (address pair)',
  'function allPairs(uint) view returns (address pair)',
  'function allPairsLength() view returns (uint)'
];

// ABI for Uniswap Pair
const PAIR_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)'
];

// Initialize provider with custom timeout
const provider = new ethers.providers.JsonRpcProvider({
  url: MONAD_TESTNET_RPC,
  timeout: 30000 // 30 second timeout
});

// Initialize router contract
const router = new ethers.Contract(UNISWAP_ROUTER, ROUTER_ABI, provider);
const factory = new ethers.Contract(UNISWAP_FACTORY, FACTORY_ABI, provider);

// Utility functions for error handling and retries
const retryUtils = {
  // Sleep with exponential backoff
  sleep: async (attempt = 0) => {
    const delay = RETRY_DELAY_BASE * Math.pow(2, attempt);
    console.log(`Waiting ${(delay / 1000).toFixed(1)} seconds before retry...`);
    return new Promise(resolve => setTimeout(resolve, delay));
  },

  // Retry an async operation with exponential backoff
  withRetry: async (operation, operationName, maxRetries = MAX_RETRIES) => {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error) {
        console.log(`${operationName} failed (attempt ${attempt + 1}/${maxRetries + 1}): ${error.message}`);
        
        if (attempt === maxRetries) {
          throw error; // Final attempt failed, re-throw error
        }
        
        // Wait before retrying
        await retryUtils.sleep(attempt);
      }
    }
  },

  // Wait for transaction with timeout
  waitForTransaction: async (tx, timeoutMs = TRANSACTION_TIMEOUT) => {
    return new Promise(async (resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Transaction confirmation timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      try {
        const receipt = await tx.wait();
        clearTimeout(timeout);
        resolve(receipt);
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
      }
    });
  }
};

// Wallet failure tracking functions
const failureTracker = {
  recordFailure: (walletName) => {
    if (!walletFailures[walletName]) {
      walletFailures[walletName] = {
        consecutiveFailures: 0,
        lastFailureRound: 0,
        totalFailures: 0
      };
    }
    
    walletFailures[walletName].consecutiveFailures++;
    walletFailures[walletName].totalFailures++;
    walletFailures[walletName].lastFailureRound = Date.now();
    
    console.log(chalk.yellow(`Wallet ${walletName} failure count: ${walletFailures[walletName].consecutiveFailures}`));
  },

  recordSuccess: (walletName) => {
    if (walletFailures[walletName]) {
      walletFailures[walletName].consecutiveFailures = 0;
    }
  },

  shouldSkipWallet: (walletName, currentRound) => {
    const failures = walletFailures[walletName];
    if (!failures) return false;
    
    if (failures.consecutiveFailures >= WALLET_FAILURE_THRESHOLD) {
      const roundsSinceFailure = currentRound - failures.lastFailureRound;
      if (roundsSinceFailure < WALLET_COOLDOWN_ROUNDS) {
        return true;
      } else {
        // Reset after cooldown
        failures.consecutiveFailures = 0;
        return false;
      }
    }
    
    return false;
  }
};

// Random utilities for automated swapping
const randomUtils = {
  // Get a random integer between min and max (inclusive)
  getRandomInt: (min, max) => {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  },
  
  // Get a random float between min and max
  getRandomFloat: (min, max) => {
    return Math.random() * (max - min) + min;
  },
  
  // Sleep for a random amount of time between min and max milliseconds (with max of 10 seconds)
  sleep: async (minMs, maxMs) => {
    const maxCapped = Math.min(maxMs, 10000); // Cap at 10 seconds
    const minCapped = Math.min(minMs, maxCapped);
    const sleepTime = randomUtils.getRandomInt(minCapped, maxCapped);
    console.log(`Waiting ${(sleepTime / 1000).toFixed(1)} seconds before next action...`);
    return new Promise(resolve => setTimeout(resolve, sleepTime));
  },
  
  // Select a random token from the available tokens
  selectRandomToken: async () => {
    const tokens = await getAllTokens();
    const tokenSymbols = Object.keys(tokens);
    const randomIndex = randomUtils.getRandomInt(0, tokenSymbols.length - 1);
    const symbol = tokenSymbols[randomIndex];
    return {
      symbol,
      address: tokens[symbol].address,
      decimals: tokens[symbol].decimals
    };
  },
  
  // Shuffle an array (Fisher-Yates algorithm)
  shuffleArray: (array) => {
    const arrayCopy = [...array];
    for (let i = arrayCopy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arrayCopy[i], arrayCopy[j]] = [arrayCopy[j], arrayCopy[i]];
    }
    return arrayCopy;
  }
};

// Function to discover tokens on Monad Testnet
async function discoverTokens() {
  const spinner = createSpinner('Discovering tokens on Monad Testnet...');
  
  try {
    // If we've already discovered tokens, return the cached list
    if (Object.keys(discoveredTokens).length > 0) {
      spinner.succeed(`Found ${Object.keys(discoveredTokens).length} tokens (cached)`);
      return discoveredTokens;
    }
    
    // Start with our predefined tokens to ensure we always have some tokens
    discoveredTokens = { ...TOKENS };
    
    // Setup a timeout promise we can use to prevent hanging RPC calls
    const timeout = (ms) => new Promise((_, reject) => 
      setTimeout(() => reject(new Error('Request timed out')), ms)
    );
    
    // Function to execute with timeout
    const withTimeout = async (promise, ms) => {
      try {
        return await Promise.race([promise, timeout(ms)]);
      } catch (error) {
        // Just return null to indicate timeout or error
        return null;
      }
    };
    
    // Try a quick API lookup first (but don't wait too long)
    spinner.text = 'Looking for tokens using Monad Explorer API...';
    try {
      const response = await withTimeout(
        axios.get('https://testnet.monadexplorer.com/api/tokens', { timeout: 3000 }),
        5000
      );
      
      if (response && response.data && Array.isArray(response.data)) {
        for (const token of response.data) {
          if (token.address && token.symbol && token.decimals) {
            discoveredTokens[token.symbol] = {
              address: token.address,
              decimals: parseInt(token.decimals)
            };
          }
        }
        spinner.text = `Found ${Object.keys(discoveredTokens).length} tokens from API`;
      }
    } catch (error) {
      spinner.text = 'API lookup failed, trying alternative methods...';
    }
    
    // Try additional API endpoints for more tokens
    const potentialApis = [
      'https://testnet.monadexplorer.com/api/v1/tokens',
      'https://testnet-api.monad.xyz/tokens',
      'https://monad-testnet-data.netlify.app/tokens.json',
      'https://testnet-scan.monad.xyz/api/tokens'
    ];
    
    for (const apiUrl of potentialApis) {
      try {
        const response = await withTimeout(
          axios.get(apiUrl, { timeout: 3000 }),
          5000
        );
        
        if (response && response.data && (Array.isArray(response.data) || response.data.tokens)) {
          const tokenList = Array.isArray(response.data) ? response.data : response.data.tokens;
          
          for (const token of tokenList) {
            if (token.address && token.symbol && token.decimals) {
              discoveredTokens[token.symbol] = {
                address: token.address,
                decimals: parseInt(token.decimals)
              };
            }
          }
          
          if (Object.keys(discoveredTokens).length > Object.keys(TOKENS).length) {
            spinner.text = `Found additional tokens from ${apiUrl}`;
            break;
          }
        }
      } catch (error) {
        // Continue to next API endpoint
      }
    }
    
    // Ensure we have at least the predefined tokens
    discoveredTokens = { ...TOKENS, ...discoveredTokens };
    
    spinner.succeed(`Found ${Object.keys(discoveredTokens).length} tokens`);
    return discoveredTokens;
  } catch (error) {
    spinner.fail(`Error discovering tokens: ${error.message}`);
    return TOKENS; // Fall back to predefined tokens
  } finally {
    if (spinner.isSpinning) spinner.stop();
  }
}

// Function to get all available tokens (both predefined and discovered)
async function getAllTokens() {
  // Start with our predefined tokens
  let allTokens = { ...TOKENS };
  
  try {
    // Add discovered tokens
    const discovered = await discoverTokens();
    allTokens = { ...allTokens, ...discovered };
    
    return allTokens;
  } catch (error) {
    console.error('Error getting all tokens:', error.message);
    return allTokens; // Fall back to predefined tokens
  }
}

// Function to find token by address
async function findTokenByAddress(address) {
  const allTokens = await getAllTokens();
  
  for (const [symbol, data] of Object.entries(allTokens)) {
    if (data.address.toLowerCase() === address.toLowerCase()) {
      return {
        symbol,
        ...data
      };
    }
  }
  
  // If not found, try to get info directly from contract
  try {
    const tokenContract = new ethers.Contract(address, ERC20_ABI, provider);
    const symbol = await tokenContract.symbol();
    const decimals = await tokenContract.decimals();
    
    return {
      symbol,
      address,
      decimals
    };
  } catch (error) {
    return null;
  }
}

// Wallet manager
class WalletManager {
  constructor(walletPath) {
    this.walletPath = walletPath || path.join(process.cwd(), 'wallets.json');
    this.wallets = {};
    this.loadWallets();
  }

  loadWallets() {
    try {
      if (fs.existsSync(this.walletPath)) {
        const data = fs.readFileSync(this.walletPath, 'utf8');
        this.wallets = JSON.parse(data);
        
        // Check if this is the safe version (no private keys) and we need the full version for workers
        if (process.env.WORKER_MODE) {
          // In worker mode, we need the private keys
          const fullWalletPath = this.walletPath.replace('.json', '_full.json');
          if (fs.existsSync(fullWalletPath)) {
            const fullData = fs.readFileSync(fullWalletPath, 'utf8');
            this.wallets = JSON.parse(fullData);
          } else {
            console.error('Full wallet file not found for worker mode');
            console.error('Please ensure you have private keys in your wallet file');
            process.exit(1);
          }
        } else {
          // In master mode, check if we have private keys, if not, we need them
          const firstWallet = Object.values(this.wallets)[0];
          if (!firstWallet || !firstWallet.privateKey) {
            console.error('ERROR: No private keys found in wallet file!');
            console.error('Your wallets.json must contain private keys for the auto-terminal feature to work.');
            console.error('Please ensure your wallets.json has this format:');
            console.error(JSON.stringify({
              "wallet1": {
                "address": "0x...",
                "privateKey": "0x..."
              }
            }, null, 2));
            process.exit(1);
          }
          
          // Create the full wallet file for workers
          this.saveFullWalletFile();
        }
        
        console.log(`Loaded ${Object.keys(this.wallets).length} wallets from ${this.walletPath}`);
      } else {
        console.log('No wallet file found.');
        this.wallets = {};
      }
    } catch (error) {
      console.error('Error loading wallets:', error);
      this.wallets = {};
    }
  }

  saveFullWalletFile() {
    // Save full version for worker processes
    const fullWalletPath = this.walletPath.replace('.json', '_full.json');
    fs.writeFileSync(fullWalletPath, JSON.stringify(this.wallets, null, 2));
  }

  getWallet(name) {
    if (!this.wallets[name]) {
      console.error(`Wallet ${name} not found`);
      return null;
    }
    
    return new ethers.Wallet(this.wallets[name].privateKey, provider);
  }

  listWallets() {
    return Object.entries(this.wallets).map(([name, data]) => ({
      name,
      address: data.address
    }));
  }

  getWalletNames() {
    return Object.keys(this.wallets);
  }
}

// Enhanced swap functions with robust error handling
async function swapMonForToken(wallet, tokenAddress, amount, slippage = 5) {
  stopAllSpinners(); // Ensure no spinners are running
  
  const spinner = createSpinner('Preparing swap from MON to token...');
  
  return await retryUtils.withRetry(async () => {
    try {
      // Calculate path and amounts
      const path = [WRAPPED_MONAD, tokenAddress];
      const amountIn = ethers.utils.parseEther(amount.toString());
      
      // Get expected output amount - don't throw on failure, just use a minimum estimate
      let amountOutMin;
      try {
        const amounts = await router.getAmountsOut(amountIn, path);
        amountOutMin = amounts[1].mul(100 - slippage).div(100);
      } catch (error) {
        console.log('Price estimation unavailable, using minimum protection');
        amountOutMin = 1; // Practically zero but not zero
      }
      
      // Prepare transaction
      const deadline = Math.floor(Date.now() / 1000) + 60 * 20; // 20 minutes from now
      
      spinner.text = 'Swapping MON for token...';
      
      // Send transaction
      const tx = await router.connect(wallet).swapExactETHForTokens(
        amountOutMin,
        path,
        wallet.address,
        deadline,
        {
          value: amountIn,
          gasLimit: GAS_LIMIT,
          gasPrice: GAS_PRICE
        }
      );
      
      spinner.text = `Waiting for transaction to be confirmed...`;
      await retryUtils.waitForTransaction(tx);
      
      spinner.succeed(`Swap completed! Transaction hash: ${tx.hash}`);
      return tx.hash;
    } catch (error) {
      spinner.text = `Swap attempt failed: ${error.message}`;
      throw error;
    } finally {
      if (spinner.isSpinning) spinner.stop();
    }
  }, 'MON to Token Swap');
}

async function swapTokenForMon(wallet, tokenAddress, amount, slippage = 5) {
  stopAllSpinners(); // Ensure no spinners are running
  
  const spinner = createSpinner('Preparing swap from token to MON...');
  
  return await retryUtils.withRetry(async () => {
    try {
      // Get token details
      const token = new ethers.Contract(tokenAddress, ERC20_ABI, provider);
      const decimals = await token.decimals();
      const tokenSymbol = await token.symbol();
      
      // Calculate amounts - ensure we respect token decimals
      const amountIn = ethers.utils.parseUnits(amount.toString(), decimals);
      const path = [tokenAddress, WRAPPED_MONAD];
      
      // Check allowance
      const allowance = await token.connect(provider).allowance(wallet.address, UNISWAP_ROUTER);
      
      // Approve if needed
      if (allowance.lt(amountIn)) {
        spinner.text = `Approving ${tokenSymbol} for swap...`;
        const approveTx = await token.connect(wallet).approve(
          UNISWAP_ROUTER,
          ethers.constants.MaxUint256,
          {
            gasLimit: 100000,
            gasPrice: GAS_PRICE
          }
        );
        await retryUtils.waitForTransaction(approveTx);
        spinner.text = 'Approval complete';
      }
      
      // Get expected output amount - don't throw on failure, just use a minimum estimate
      let amountOutMin;
      try {
        const amounts = await router.getAmountsOut(amountIn, path);
        amountOutMin = amounts[1].mul(100 - slippage).div(100);
      } catch (error) {
        console.log('Price estimation unavailable, using minimum protection');
        amountOutMin = 1; // Practically zero but not zero
      }
      
      // Prepare transaction
      const deadline = Math.floor(Date.now() / 1000) + 60 * 20; // 20 minutes from now
      
      spinner.text = 'Swapping token for MON...';
      
      // Send transaction
      const tx = await router.connect(wallet).swapExactTokensForETH(
        amountIn,
        amountOutMin,
        path,
        wallet.address,
        deadline,
        {
          gasLimit: GAS_LIMIT,
          gasPrice: GAS_PRICE
        }
      );
      
      spinner.text = `Waiting for transaction to be confirmed...`;
      await retryUtils.waitForTransaction(tx);
      
      spinner.succeed(`Swap completed! Transaction hash: ${tx.hash}`);
      return tx.hash;
    } catch (error) {
      spinner.text = `Swap attempt failed: ${error.message}`;
      throw error;
    } finally {
      if (spinner.isSpinning) spinner.stop();
    }
  }, 'Token to MON Swap');
}

async function performRoundtrip(wallet, tokenAddress, amount, slippage = 5) {
  stopAllSpinners(); // Ensure no spinners are running
  
  console.log(`Beginning roundtrip: MON -> Token -> MON`);
  
  try {
    // First swap: MON to Token
    const swap1Hash = await swapMonForToken(wallet, tokenAddress, amount / 2, slippage);
    console.log(`First swap completed: ${swap1Hash}`);
    
    // Get token balance with retry
    const token = new ethers.Contract(tokenAddress, ERC20_ABI, provider);
    const decimals = await retryUtils.withRetry(async () => {
      return await token.decimals();
    }, 'Get token decimals');
    
    const balance = await retryUtils.withRetry(async () => {
      return await token.balanceOf(wallet.address);
    }, 'Get token balance');
    
    const tokenAmount = ethers.utils.formatUnits(balance, decimals);
    console.log(`Token balance: ${tokenAmount}`);
    
    // Second swap: Token to MON
    const swap2Hash = await swapTokenForMon(wallet, tokenAddress, tokenAmount, slippage);
    console.log(`Second swap completed: ${swap2Hash}`);
    
    return {
      success: true,
      swaps: [swap1Hash, swap2Hash]
    };
  } catch (error) {
    console.error(`Roundtrip failed: ${error.message}`);
    return {
      success: false,
      error: error.message
    };
  }
}

// Function for worker process to handle a group of wallets
async function runWorkerProcess(walletNames) {
  // Set worker mode environment variable
  process.env.WORKER_MODE = 'true';
  
  const walletManager = new WalletManager();
  
  console.log(chalk.blue(`\n=== Worker Process Started for ${walletNames.length} wallets ===`));
  console.log(`Target: ${SWAPS_PER_WALLET} swaps per wallet`);
  console.log(`Wallets: ${walletNames.join(', ')}`);
  console.log(chalk.yellow(`Error Handling: Max ${MAX_RETRIES} retries, ${WALLET_FAILURE_THRESHOLD} failure threshold`));
  
  const results = [];
  const overallResults = {};
  
  // Initialize results tracking for each wallet
  for (const name of walletNames) {
    overallResults[name] = {
      completedSwaps: 0,
      successfulSwaps: 0,
      failures: []
    };
  }
  
  // Perform swaps in rounds, with each wallet completing one swap per round
  for (let round = 0; round < SWAPS_PER_WALLET; round++) {
    console.log(chalk.yellow(`\n=== Round ${round + 1}/${SWAPS_PER_WALLET} ===`));
    
    // Shuffle wallet names for this round to randomize order
    const randomizedWallets = randomUtils.shuffleArray(walletNames);
    
    for (let i = 0; i < randomizedWallets.length; i++) {
      const name = randomizedWallets[i];
      
      // Check if we should skip this wallet due to consecutive failures
      if (failureTracker.shouldSkipWallet(name, round)) {
        console.log(chalk.red(`Skipping wallet ${name} (cooling down after failures)`));
        continue;
      }
      
      const wallet = walletManager.getWallet(name);
      if (!wallet) continue;
      
      console.log(`\nProcessing wallet ${i+1}/${randomizedWallets.length} in this round: ${name} (${wallet.address})`);
      console.log(`This is swap ${round+1}/${SWAPS_PER_WALLET} for this wallet`);
      
      try {
        // Randomly select a token for each swap
        const randomToken = await randomUtils.selectRandomToken();
        console.log(`Selected random token for this roundtrip: ${randomToken.symbol}`);
        
        // Get current MON balance to determine possible amount
        const currentMonBalance = await retryUtils.withRetry(async () => {
          return await provider.getBalance(wallet.address);
        }, 'Get MON balance');
        
        const currentMonFloat = parseFloat(ethers.utils.formatEther(currentMonBalance));
        const maxPossibleAmount = Math.min(MAX_AMOUNT, currentMonFloat * 0.7);
        
        if (maxPossibleAmount < MIN_AMOUNT) {
          console.log(chalk.red(`MON balance (${currentMonFloat}) is too low for minimum swap amount (${MIN_AMOUNT}). Skipping this swap.`));
          overallResults[name].failures.push({
            round: round + 1,
            error: 'Insufficient balance'
          });
          continue;
        }
        
        // Calculate a random amount to use for this roundtrip
        const randomAmount = randomUtils.getRandomFloat(MIN_AMOUNT, maxPossibleAmount);
        console.log(`Using random amount: ${randomAmount.toFixed(4)} MON`);
        
        // Perform the roundtrip
        const result = await performRoundtrip(wallet, randomToken.address, randomAmount, SLIPPAGE);
        
        // Record results
        if (result.success) {
          overallResults[name].completedSwaps++;
          overallResults[name].successfulSwaps++;
          failureTracker.recordSuccess(name); // Reset failure counter
          
          results.push({
            round: round + 1,
            wallet: name,
            success: true,
            token: randomToken.symbol,
            amount: randomAmount.toFixed(4),
            hashes: result.swaps
          });
          
          console.log(chalk.green(`✅ Roundtrip successful for ${name}`));
        } else {
          overallResults[name].completedSwaps++;
          overallResults[name].failures.push({
            round: round + 1,
            error: result.error
          });
          failureTracker.recordFailure(name);
          
          results.push({
            round: round + 1,
            wallet: name,
            success: false,
            token: randomToken.symbol,
            error: result.error
          });
          
          console.log(chalk.red(`❌ Roundtrip failed for ${name}: ${result.error}`));
        }
      } catch (error) {
        console.error(chalk.red(`Critical error for wallet ${name} in round ${round + 1}: ${error.message}`));
        
        // Record failure
        overallResults[name].completedSwaps++;
        overallResults[name].failures.push({
          round: round + 1,
          error: error.message
        });
        failureTracker.recordFailure(name);
        
        results.push({
          round: round + 1,
          wallet: name,
          success: false,
          error: error.message
        });
      }
      
      // Short delay between wallets - using capped delay to max 10 seconds
      if (i < randomizedWallets.length - 1) {
        await randomUtils.sleep(1000, 10000);
      }
    }
    
    // Short delay between rounds - using capped delay to max 10 seconds
    if (round < SWAPS_PER_WALLET - 1) {
      console.log(chalk.blue(`\nCompleted round ${round + 1}. Preparing for next round...`));
      await randomUtils.sleep(5000, 10000);
    }
  }
  
  // Display summary
  console.log(chalk.blue('\n=== Worker Process Summary ==='));
  
  let totalSuccessful = 0;
  let totalAttempted = 0;
  
  for (const [name, stats] of Object.entries(overallResults)) {
    totalSuccessful += stats.successfulSwaps;
    totalAttempted += stats.completedSwaps;
    
    const successRate = stats.completedSwaps > 0 ? 
                        Math.round((stats.successfulSwaps / stats.completedSwaps) * 100) : 0;
    
    const walletFailureInfo = walletFailures[name];
    const totalFailureCount = walletFailureInfo ? walletFailureInfo.totalFailures : 0;
    
    console.log(`${name}: ${stats.successfulSwaps}/${stats.completedSwaps} successful (${successRate}%) - Total failures: ${totalFailureCount}`);
  }
  
  const overallSuccessRate = totalAttempted > 0 ? 
                           Math.round((totalSuccessful / totalAttempted) * 100) : 0;
  
  console.log(`\nOverall: ${totalSuccessful}/${totalAttempted} successful swaps (${overallSuccessRate}%)`);
  console.log(chalk.green('🎉 Worker process completed successfully!'));
  
  return {
    results,
    summary: overallResults
  };
}

// Function to spawn terminal based on OS
function spawnTerminal(command, args, cwd) {
  const platform = os.platform();
  
  if (platform === 'win32') {
    // Windows - open new command prompt window
    return spawn('cmd', ['/c', 'start', 'cmd', '/k', `node ${args.join(' ')}`], {
      cwd: cwd,
      detached: true,
      stdio: 'ignore'
    });
  } else if (platform === 'darwin') {
    // macOS - open new Terminal window
    const script = `tell application "Terminal" to do script "cd ${cwd} && node ${args.join(' ')}"`;
    return spawn('osascript', ['-e', script], {
      detached: true,
      stdio: 'ignore'
    });
  } else {
    // Linux - try gnome-terminal, xterm, or konsole
    const terminals = ['gnome-terminal', 'xterm', 'konsole'];
    for (const terminal of terminals) {
      try {
        if (terminal === 'gnome-terminal') {
          return spawn(terminal, ['--', 'bash', '-c', `cd ${cwd} && node ${args.join(' ')} && read -p "Press Enter to continue..."`], {
            detached: true,
            stdio: 'ignore'
          });
        } else {
          return spawn(terminal, ['-e', `bash -c "cd ${cwd} && node ${args.join(' ')} && read -p 'Press Enter to continue...'"`], {
            detached: true,
            stdio: 'ignore'
          });
        }
      } catch (e) {
        continue;
      }
    }
    
    // Fallback - just spawn without new terminal
    return spawn('node', args, {
      cwd: cwd,
      stdio: 'inherit'
    });
  }
}

// Main function to orchestrate multiple worker processes
async function runMasterProcess() {
  console.log(
    chalk.blue(
      figlet.textSync('Monad Uniswap', { horizontalLayout: 'full' })
    )
  );
  console.log(chalk.yellow('Auto Multi-Terminal Uniswap for Monad Testnet\n'));
  console.log(chalk.green('🛡️  Enhanced with robust error handling and retry logic'));
  
  // Load wallets
  const walletManager = new WalletManager();
  const walletNames = walletManager.getWalletNames();
  
  if (walletNames.length === 0) {
    console.error('No wallets found. Please add wallets first.');
    process.exit(1);
  }
  
  console.log(chalk.green(`Found ${walletNames.length} wallets`));
  console.log(chalk.green(`Configuration: ${WALLETS_PER_GROUP} wallets per terminal`));
  console.log(chalk.green(`Each wallet will perform ${SWAPS_PER_WALLET} swaps`));
  console.log(chalk.blue(`Error handling: ${MAX_RETRIES} max retries, ${TRANSACTION_TIMEOUT/1000}s tx timeout`));
  
  // 🎲 RANDOMLY SHUFFLE WALLETS before distributing to terminals
  console.log(chalk.yellow('🎲 Randomly shuffling wallets for distribution...'));
  const shuffledWalletNames = randomUtils.shuffleArray(walletNames);
  console.log(chalk.green(`✅ Wallets shuffled! Random distribution across terminals.`));
  console.log(chalk.gray(`Original order: ${walletNames.slice(0, 5).join(', ')}${walletNames.length > 5 ? '...' : ''}`));
  console.log(chalk.gray(`Shuffled order: ${shuffledWalletNames.slice(0, 5).join(', ')}${shuffledWalletNames.length > 5 ? '...' : ''}`));
  
  // Split shuffled wallets into groups
  const walletGroups = [];
  for (let i = 0; i < shuffledWalletNames.length; i += WALLETS_PER_GROUP) {
    const group = shuffledWalletNames.slice(i, i + WALLETS_PER_GROUP);
    walletGroups.push(group);
  }
  
  console.log(chalk.blue(`\nStarting ${walletGroups.length} worker processes with random wallet distribution...`));
  
  // Spawn worker processes in new terminals
  const workerProcesses = [];
  
  for (let i = 0; i < walletGroups.length; i++) {
    const group = walletGroups[i];
    console.log(chalk.yellow(`Starting Terminal ${i + 1} with randomly selected wallets: ${group.join(', ')}`));
    
    // Spawn a new terminal window for this group
    const args = [__filename, '--worker', ...group];
    const workerProcess = spawnTerminal('node', args, process.cwd());
    
    workerProcesses.push(workerProcess);
    
    // Add a small delay between starting processes
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  
  console.log(chalk.green(`\n🎉 All ${walletGroups.length} worker processes started with random wallet distribution!`));
  console.log(chalk.green('Each terminal has a unique random set of wallets with no duplicates.'));
  console.log(chalk.green('You can monitor progress in each terminal.'));
  console.log(chalk.blue('The workers will automatically handle errors and continue running.'));
  console.log(chalk.blue('\nPress Ctrl+C to exit the master process.'));
  
  // Keep the master process alive
  process.stdin.resume();
}

// Enhanced error handling for the main process
process.on('SIGINT', () => {
  console.log("\n🛑 Exiting gracefully...");
  stopAllSpinners();
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  console.error(chalk.red('❌ Uncaught exception (handled):'), err.message);
  console.log(chalk.yellow('🔄 Continuing execution...'));
  stopAllSpinners();
  // Don't exit, just log and continue
});

process.on('unhandledRejection', (reason, promise) => {
  console.error(chalk.red('❌ Unhandled rejection (handled):'), reason);
  console.log(chalk.yellow('🔄 Continuing execution...'));
  stopAllSpinners();
  // Don't exit, just log and continue
});

// Check if this is a worker process
if (process.argv.includes('--worker')) {
  // This is a worker process
  const workerWallets = process.argv.slice(process.argv.indexOf('--worker') + 1);
  runWorkerProcess(workerWallets).catch((error) => {
    console.error(chalk.red('Worker process error (handled):'), error.message);
    console.log(chalk.yellow('Worker will continue running...'));
  });
} else {
  // This is the master process
  runMasterProcess().catch(console.error);
}