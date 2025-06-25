// extract-addresses.js
const fs = require('fs');
const path = require('path');

// Function to extract wallet addresses from wallet.json
function extractWalletAddresses(walletJsonPath, outputPath) {
  try {
    // Read the wallet.json file
    const walletData = JSON.parse(fs.readFileSync(walletJsonPath, 'utf8'));
    
    // Extract just the addresses
    const addresses = Object.values(walletData).map(wallet => wallet.address);
    
    // Filter out any empty addresses
    const validAddresses = addresses.filter(address => address && address.length > 0);
    
    // Write addresses to the output file (one per line)
    fs.writeFileSync(outputPath, validAddresses.join('\n'), 'utf8');
    
    console.log(`Successfully extracted ${validAddresses.length} wallet addresses to ${outputPath}`);
    return validAddresses.length;
  } catch (error) {
    console.error('Error extracting wallet addresses:', error.message);
    return 0;
  }
}

// Main function
function main() {
  const walletJsonPath = path.join(process.cwd(), 'wallets.json');
  const outputPath = path.join(process.cwd(), 'recipient-addresses.txt');
  
  console.log(`Reading wallet data from: ${walletJsonPath}`);
  console.log(`Writing addresses to: ${outputPath}`);
  
  const count = extractWalletAddresses(walletJsonPath, outputPath);
  
  if (count > 0) {
    console.log('\nNext steps:');
    console.log('1. Run the batch transfer script: node monad-batch-transfer.js');
    console.log('2. When prompted for recipient addresses, choose "Load from a file"');
    console.log(`3. Enter the path to the file: ${outputPath}`);
  } else {
    console.log('No valid addresses found in the wallet file.');
  }
}

// Run the script
main();