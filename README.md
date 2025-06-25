# Monad Uniswap CLI

This project provides a set of command-line tools for interacting with Uniswap and batch-transferring tokens on the Monad blockchain. It includes scripts for extracting addresses, performing batch transfers, and managing wallets securely.

## Features
- Batch transfer tokens to multiple addresses
- Extract and manage wallet addresses
- Interact with Uniswap via CLI

## Getting Started

1. Clone the repository:
   ```powershell
   git clone https://github.com/atechwebsol01/monad-uniswap-cli.git
   cd monad-uniswap-cli
   ```
2. Install dependencies:
   ```powershell
   npm install
   ```
3. Usage examples:
   - Extract addresses:
     ```powershell
     node extract-addresses.js
     ```
   - Batch transfer:
     ```powershell
     node monad-batch-transfer.js
     ```
   - Uniswap CLI:
     ```powershell
     node monad-uniswap-cli.js
     ```

## Security
Sensitive files like `wallets.json` are excluded from version control. Never share your private keys.

## License
MIT
