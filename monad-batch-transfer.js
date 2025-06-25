// monad-batch-transfer.js

const ethers = require('ethers');
const fs = require('fs');
const path = require('path');
const inquirer = require('inquirer');
const chalk = require('chalk');
const ora = require('ora');

// Configuration
const MONAD_TESTNET_RPC = 'https://testnet-rpc.monad.xyz';
const CHAIN_ID = 10143;
const GAS_LIMIT = 21000; // Basic transfer gas limit
const GAS_PRICE = ethers.utils.parseUnits('50', 'gwei'); // Fixed at 50 gwei on testnet

// Initialize provider
const provider = new ethers.providers.JsonRpcProvider(MONAD_TESTNET_RPC);

// Track active spinners
let activeSpinner = null;

function createSpinner(text) {
  activeSpinner = ora(text).start();
  return activeSpinner;
}

function stopSpinner() {
  if (activeSpinner && activeSpinner.isSpinning) {
    activeSpinner.stop();
  }
  activeSpinner = null;
}

async function batchTransfer(senderWallet, recipients, amountPerWallet, delayBetweenTxs = 2000) {
  const spinner = createSpinner('Preparing batch transfer...');
  
  try {
    // Convert amount to wei
    const amountInWei = ethers.utils.parseEther(amountPerWallet.toString());
    
    // Get initial balance
    const initialBalance = await provider.getBalance(senderWallet.address);
    const requiredBalance = amountInWei.mul(recipients.length);
    
    console.log(`\nSender address: ${senderWallet.address}`);
    console.log(`Initial balance: ${ethers.utils.formatEther(initialBalance)} MON`);
    console.log(`Required balance: ${ethers.utils.formatEther(requiredBalance)} MON (${recipients.length} recipients × ${amountPerWallet} MON)`);
    
    // Check if we have enough balance
    if (initialBalance.lt(requiredBalance)) {
      spinner.fail(chalk.red(`Insufficient balance! Need at least ${ethers.utils.formatEther(requiredBalance)} MON.`));
      return {
        success: false,
        message: "Insufficient balance"
      };
    }
    
    spinner.text = `Starting batch transfer to ${recipients.length} wallets...`;
    
    const results = [];
    let successCount = 0;
    let failCount = 0;
    
    // Get starting nonce
    let nonce = await provider.getTransactionCount(senderWallet.address, "latest");
    
    for (let i = 0; i < recipients.length; i++) {
      const recipient = recipients[i];
      
      try {
        spinner.text = `Sending ${amountPerWallet} MON to wallet ${i+1}/${recipients.length}: ${recipient}`;
        
        // Prepare transaction
        const tx = {
          to: recipient,
          value: amountInWei,
          gasLimit: GAS_LIMIT,
          gasPrice: GAS_PRICE,
          chainId: CHAIN_ID,
          nonce: nonce + i // Use incrementing nonce
        };
        
        // Sign and send transaction
        const signedTx = await senderWallet.signTransaction(tx);
        const txResponse = await provider.sendTransaction(signedTx);
        
        results.push({
          recipient,
          hash: txResponse.hash,
          status: 'success'
        });
        
        successCount++;
        
        // Wait for a delay before next transaction to avoid rate limits
        if (i < recipients.length - 1) {
          await new Promise(resolve => setTimeout(resolve, delayBetweenTxs));
        }
      } catch (error) {
        console.error(`\nError sending to ${recipient}: ${error.message}`);
        results.push({
          recipient,
          hash: null,
          status: 'failed',
          error: error.message
        });
        
        failCount++;
      }
    }
    
    spinner.succeed(`Batch transfer completed! ${successCount} successful, ${failCount} failed.`);
    
    // Get final balance
    const finalBalance = await provider.getBalance(senderWallet.address);
    console.log(`\nFinal balance: ${ethers.utils.formatEther(finalBalance)} MON`);
    console.log(`Total MON spent: ${ethers.utils.formatEther(initialBalance.sub(finalBalance))} MON`);
    
    return {
      success: true,
      successCount,
      failCount,
      results
    };
  } catch (error) {
    spinner.fail(`Batch transfer error: ${error.message}`);
    return {
      success: false,
      message: error.message
    };
  } finally {
    if (spinner.isSpinning) {
      spinner.stop();
    }
  }
}

// Load wallet from private key
function getWalletFromPrivateKey(privateKey) {
  try {
    return new ethers.Wallet(privateKey, provider);
  } catch (error) {
    console.error('Invalid private key:', error.message);
    return null;
  }
}

// Parse recipient list from file
function parseRecipientsFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n').filter(line => line.trim());
    
    // Filter to only valid addresses
    const validAddresses = [];
    const invalidAddresses = [];
    
    for (const line of lines) {
      const address = line.trim();
      if (ethers.utils.isAddress(address)) {
        validAddresses.push(address);
      } else {
        invalidAddresses.push(address);
      }
    }
    
    console.log(`Found ${validAddresses.length} valid addresses in the file.`);
    if (invalidAddresses.length > 0) {
      console.log(chalk.yellow(`Warning: Skipped ${invalidAddresses.length} invalid addresses.`));
    }
    
    return validAddresses;
  } catch (error) {
    console.error('Error parsing recipients file:', error.message);
    return [];
  }
}

// Split large batches into smaller chunks to avoid transaction errors
function splitIntoChunks(recipients, chunkSize = 50) {
  const chunks = [];
  for (let i = 0; i < recipients.length; i += chunkSize) {
    chunks.push(recipients.slice(i, i + chunkSize));
  }
  return chunks;
}

// Main function
async function main() {
  try {
    console.log(chalk.blue('\n=== MON Batch Transfer Tool ===\n'));
    
    // Get private key
    const { privateKey } = await inquirer.prompt([
      {
        type: 'password',
        name: 'privateKey',
        message: 'Enter your private key:',
        validate: (input) => input.length > 0 ? true : 'Please enter a private key'
      }
    ]);
    
    const senderWallet = getWalletFromPrivateKey(privateKey);
    if (!senderWallet) {
      console.error(chalk.red('Invalid private key. Please try again.'));
      return;
    }
    
    // Get recipient list file or addresses
    const { recipientSource } = await inquirer.prompt([
      {
        type: 'list',
        name: 'recipientSource',
        message: 'How would you like to provide recipient addresses?',
        choices: [
          { name: 'Load from a file (one address per line)', value: 'file' },
          { name: 'Enter addresses manually', value: 'manual' }
        ]
      }
    ]);
    
    let recipients = [];
    
    if (recipientSource === 'file') {
      const { filePath } = await inquirer.prompt([
        {
          type: 'input',
          name: 'filePath',
          message: 'Enter the path to the file containing recipient addresses (one per line):',
          validate: (input) => input.length > 0 ? true : 'Please enter a file path'
        }
      ]);
      
      recipients = parseRecipientsFile(filePath);
      
      if (recipients.length === 0) {
        console.error(chalk.red('No valid addresses found in the file. Please try again.'));
        return;
      }
    } else {
      const { addressInput } = await inquirer.prompt([
        {
          type: 'input',
          name: 'addressInput',
          message: 'Enter recipient addresses (comma-separated):',
          validate: (input) => input.length > 0 ? true : 'Please enter at least one address'
        }
      ]);
      
      const addresses = addressInput.split(',').map(addr => addr.trim());
      
      for (const address of addresses) {
        if (ethers.utils.isAddress(address)) {
          recipients.push(address);
        } else {
          console.log(chalk.yellow(`Warning: Skipping invalid address: ${address}`));
        }
      }
      
      if (recipients.length === 0) {
        console.error(chalk.red('No valid addresses provided. Please try again.'));
        return;
      }
    }
    
    // Get amount to send per wallet
    const { amountPerWallet, chunkSize, delayBetweenTxs, confirmTransfer } = await inquirer.prompt([
      {
        type: 'number',
        name: 'amountPerWallet',
        message: 'Enter MON amount to send to each wallet:',
        default: 10,
        validate: (input) => input > 0 ? true : 'Amount must be greater than 0'
      },
      {
        type: 'number',
        name: 'chunkSize',
        message: 'Enter maximum recipients per batch (recommended: 50):',
        default: 50,
        validate: (input) => input > 0 ? true : 'Chunk size must be greater than 0'
      },
      {
        type: 'number',
        name: 'delayBetweenTxs',
        message: 'Enter delay between transactions in milliseconds (recommended: 2000):',
        default: 2000,
        validate: (input) => input >= 0 ? true : 'Delay must be non-negative'
      },
      {
        type: 'confirm',
        name: 'confirmTransfer',
        message: (answers) => `Confirm sending ${answers.amountPerWallet} MON to each of ${recipients.length} wallets (total: ${answers.amountPerWallet * recipients.length} MON)?`,
        default: false
      }
    ]);
    
    if (!confirmTransfer) {
      console.log(chalk.yellow('Transfer cancelled.'));
      return;
    }
    
    // Split recipients into chunks if necessary
    const recipientChunks = splitIntoChunks(recipients, chunkSize);
    
    console.log(`\nDivided ${recipients.length} recipients into ${recipientChunks.length} batch(es).`);
    
    // Process each batch
    let totalSuccess = 0;
    let totalFail = 0;
    
    for (let i = 0; i < recipientChunks.length; i++) {
      const chunk = recipientChunks[i];
      console.log(chalk.blue(`\n--- Processing batch ${i+1}/${recipientChunks.length} (${chunk.length} recipients) ---`));
      
      const result = await batchTransfer(senderWallet, chunk, amountPerWallet, delayBetweenTxs);
      
      if (result.success) {
        totalSuccess += result.successCount;
        totalFail += result.failCount;
      }
      
      // Wait between batches
      if (i < recipientChunks.length - 1) {
        console.log(`Waiting 10 seconds before processing next batch...`);
        await new Promise(resolve => setTimeout(resolve, 10000));
      }
    }
    
    console.log(chalk.green(`\nBatch transfer process completed!`));
    console.log(`Total successful transfers: ${totalSuccess}`);
    console.log(`Total failed transfers: ${totalFail}`);
    
  } catch (error) {
    stopSpinner();
    console.error(chalk.red(`\nError: ${error.message}`));
  }
}

// Run the script
main().catch(console.error);