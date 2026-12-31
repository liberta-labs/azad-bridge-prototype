# Run from this folder, in the shell where Foundry is installed.

# Settings of a testnet run, when the file exists. See .env.example in the project root.
# Only the two relayers' addresses and the Aztec side's settings are passed on to the deploy script.
# ENV_FILE names another settings file, such as ../.env.testnet4 for step 7f's run on testnet4.
ENV_FILE ?= ../.env
-include $(ENV_FILE)

# A file saved on Windows ends its lines with a carriage return, which would end up inside
# each value.
CR := $(shell printf '\r')
HEADER_RELAYER := $(subst $(CR),,$(HEADER_RELAYER))
CELESTIA_RELAYER := $(subst $(CR),,$(CELESTIA_RELAYER))
export HEADER_RELAYER CELESTIA_RELAYER
# The Aztec side of stage 2 (SPEC.md section 12, stage 2 build order step 7e). Each is passed on only
# when it is set, since the deploy script reads an empty value as an error.
AZTEC_ROLLUP := $(subst $(CR),,$(AZTEC_ROLLUP))
ZBTC_ADDRESS := $(subst $(CR),,$(ZBTC_ADDRESS))
AZTEC_GATE := $(subst $(CR),,$(AZTEC_GATE))
ifneq ($(AZTEC_ROLLUP),)
export AZTEC_ROLLUP
endif
ifneq ($(ZBTC_ADDRESS),)
export ZBTC_ADDRESS
endif
ifneq ($(AZTEC_GATE),)
export AZTEC_GATE
endif
DEPLOYER_ADDRESS := $(subst $(CR),,$(DEPLOYER_ADDRESS))

# A settings file for a deployment, by its path from the project root, such as
# settings/short-signet.toml: the deploy script takes its figures in place of the chain's
# (docs/settings.md). Empty takes the chain's. The settings file of the run can name one as
# AZAD_SETTINGS.
SETTINGS ?= $(AZAD_SETTINGS)
SETTINGS := $(subst $(CR),,$(SETTINGS))

# The public testnet's RPC URL is the one the clients use. It names Sepolia, the default, or Hoodi,
# and the deploy scripts take that chain's settings.

# forge sets each transaction's gas limit from its own simulation, times this percentage. Its
# simulation prices deployed code at 200 gas a byte. Sepolia prices it at about 1,540, so the default
# leaves room for Sepolia: a limit only caps the gas, and a transaction pays for what it uses. Hoodi
# prices it as forge does, and there the largest contracts' limits at this percentage would pass
# Hoodi's block gas limit, so a deploy to Hoodi passes GAS_MULTIPLIER=130, forge's own figure.
GAS_MULTIPLIER ?= 900
TESTNET_RPC_URL ?= $(subst $(CR),,$(AZAD_EVM_URL))

ANVIL_RPC_URL ?= http://127.0.0.1:8545
# Account 0 of Anvil's published development accounts. Its key is public, so it is for a local
# chain only. Every other deployment takes its key from the encrypted keystore.
ANVIL_PRIVATE_KEY ?= 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
# The name of the keystore account that deploys to a public testnet.
DEPLOYER_ACCOUNT ?= azad-deployer
DEPLOYER_ACCOUNT := $(subst $(CR),,$(DEPLOYER_ACCOUNT))
# Slither lives in its own Python environment.
SLITHER ?= $(HOME)/.venvs/slither/bin/slither

# Default target
.PHONY: help
help:
	@echo "Available commands:"
	@echo "  make build            - Build the contracts"
	@echo "  make test             - Run the tests"
	@echo "  make fmt              - Format the Solidity sources"
	@echo "  make check            - What CI runs: format check, build, tests"
	@echo "  make lint             - Run forge's linter over src/"
	@echo "  make slither          - Run the Slither static analyzer over src/"
	@echo "  make anvil            - Start a local Anvil node"
	@echo "  make deploy-anvil     - Deploy everything to a local Anvil chain"
	@echo "  make import-deployer  - Store the deployer key in the encrypted keystore (once)"
	@echo "  make deploy-sepolia   - Deploy everything to Sepolia with the keystore account"
	@echo "  make deploy-hoodi GAS_MULTIPLIER=130 - The same on Hoodi: AZAD_EVM_URL names the chain"
	@echo "  make deploy-stage2-anvil - Deploy stage 2 to a local Anvil chain"
	@echo "  make deploy-stage2-sepolia - Deploy stage 2 to Sepolia with the keystore account"
	@echo "  make deploy-stage2-hoodi GAS_MULTIPLIER=130 - The same on Hoodi"
	@echo "  make deploy-stage2-testnet-run - Stage 2, with the settings of stage 2's testnet run"
	@echo "  make gate-address - Where the gate to Aztec will land, for zBTC's deploy on Aztec"
	@echo "  make deploy-stage2-testnet4-run ENV_FILE=../.env.testnet4 - Deploy for a run on testnet4, with the reduced proof program at the judge"
	@echo "  make <a deploy target> SETTINGS=settings/short-signet.toml - Deploy with a settings file's figures (docs/settings.md)"
	@echo "  make addresses       - Show every record of a chain's addresses (CHAIN=11155111 by default)"
	@echo "  make clean            - Clean build artifacts"
	@echo "  make install          - Install dependencies (git submodules under lib/)"

# Build
.PHONY: build
build:
	forge build

# Test
.PHONY: test
test:
	forge test

# Format
.PHONY: fmt
fmt:
	forge fmt

.PHONY: check
check:
	forge fmt --check
	forge build
	forge test -vvv

.PHONY: lint
lint:
	forge lint

# Static analysis. Dependencies, tests and scripts are left out.
.PHONY: slither
slither:
	$(SLITHER) . --filter-paths "lib|test|script"

# Start Anvil
.PHONY: anvil
anvil:
	anvil --steps-tracing

# ---------- Deployment ----------
# One script deploys every contract of stage 1 and records the addresses in
# deployments/<chain id>.json. The settings come from script/HelperConfig.s.sol, chosen by the
# chain the script runs on.

# Every deploy target hands the settings file's path to the deploy script. The tests do not get it:
# they check the chains' own settings.
ifneq ($(SETTINGS),)
deploy-anvil deploy-sepolia deploy-hoodi: export AZAD_SETTINGS := $(SETTINGS)
deploy-stage2-anvil deploy-stage2-sepolia deploy-stage2-hoodi: export AZAD_SETTINGS := $(SETTINGS)
deploy-stage2-testnet-run deploy-stage2-testnet4-run: export AZAD_SETTINGS := $(SETTINGS)
endif

.PHONY: deploy-anvil
deploy-anvil:
	forge script script/Deploy.s.sol \
		--rpc-url $(ANVIL_RPC_URL) \
		--broadcast \
		--private-key $(ANVIL_PRIVATE_KEY)

# Asks for the private key and a password, and stores the key encrypted under the account name.
.PHONY: import-deployer
import-deployer:
	cast wallet import $(DEPLOYER_ACCOUNT) --interactive

# Asks for the keystore password. The RPC URL and HEADER_RELAYER come from ../.env, and the
# STUB operators from the file "npm run testnet -- init" writes.
.PHONY: deploy-sepolia
deploy-sepolia:
	@if [ -z "$(TESTNET_RPC_URL)" ] || [ -z "$(HEADER_RELAYER)" ]; then \
		echo "Set AZAD_EVM_URL and HEADER_RELAYER in ../.env. Run npm run testnet -- init in the project root first."; exit 1; \
	fi
	@if [ -z "$$OPERATORS_FILE" ] && [ ! -f script/config/testnet-operators.json ]; then \
		echo "No script/config/testnet-operators.json. Run npm run testnet -- init in the project root first."; exit 1; \
	fi
	forge script script/Deploy.s.sol \
		--rpc-url $(TESTNET_RPC_URL) \
		--broadcast \
		--slow \
		--gas-estimate-multiplier $(GAS_MULTIPLIER) \
		--account $(DEPLOYER_ACCOUNT)

# The deploy targets work on the chain AZAD_EVM_URL names. These names say that it is Hoodi, where
# the deploy also takes GAS_MULTIPLIER=130.
.PHONY: deploy-hoodi deploy-stage2-hoodi
deploy-hoodi: deploy-sepolia
deploy-stage2-hoodi: deploy-stage2-sepolia

# Stage 2 has its own script, which records the addresses in deployments/<chain id>-stage2.json.
# Its settings come from script/HelperConfigStage2.s.sol, chosen the same way.
.PHONY: deploy-stage2-anvil
deploy-stage2-anvil:
	forge script script/DeployStage2.s.sol \
		--rpc-url $(ANVIL_RPC_URL) \
		--broadcast \
		--private-key $(ANVIL_PRIVATE_KEY)

# Asks for the keystore password. The RPC URL and the two relayers' addresses come from ../.env.
# No operator is named at deployment: each registers with the transaction set afterwards.
.PHONY: deploy-stage2-sepolia
deploy-stage2-sepolia:
	@if [ -z "$(TESTNET_RPC_URL)" ] || [ -z "$(HEADER_RELAYER)" ] || [ -z "$(CELESTIA_RELAYER)" ]; then \
		echo "Set AZAD_EVM_URL, HEADER_RELAYER and CELESTIA_RELAYER in ../.env. Run npm run testnet -- init, then npm run testnet:stage2 -- init, in the project root first."; exit 1; \
	fi
	forge script script/DeployStage2.s.sol \
		--rpc-url $(TESTNET_RPC_URL) \
		--broadcast \
		--slow \
		--gas-estimate-multiplier $(GAS_MULTIPLIER) \
		--account $(DEPLOYER_ACCOUNT)

# The same, with the short waits and windows of stage 2's testnet run (SPEC.md section 12, stage 2
# build order step 7) in place of the starting figures.
.PHONY: deploy-stage2-testnet-run
deploy-stage2-testnet-run:
	@if [ -z "$(TESTNET_RPC_URL)" ] || [ -z "$(HEADER_RELAYER)" ] || [ -z "$(CELESTIA_RELAYER)" ]; then \
		echo "Set AZAD_EVM_URL, HEADER_RELAYER and CELESTIA_RELAYER in ../.env. Run npm run testnet -- init, then npm run testnet:stage2 -- init, in the project root first."; exit 1; \
	fi
	forge script script/DeployStage2.s.sol \
		--sig "runForTestnetRun()" \
		--rpc-url $(TESTNET_RPC_URL) \
		--broadcast \
		--slow \
		--gas-estimate-multiplier $(GAS_MULTIPLIER) \
		--account $(DEPLOYER_ACCOUNT)

# A run on testnet4: the testnet run's settings with a 0.002 BTC deposit and windows in Bitcoin
# blocks eight times as long, recorded in deployments/<chain id>-stage2-testnet4.json. The judge
# takes the key of the reduced proof program's build for the deposit unit, so the target refuses a
# settings file with a unit that program has no build for (HelperConfigStage2__NoProgramForUnit).
.PHONY: deploy-stage2-testnet4-run
deploy-stage2-testnet4-run:
	@if [ -z "$(TESTNET_RPC_URL)" ] || [ -z "$(HEADER_RELAYER)" ] || [ -z "$(CELESTIA_RELAYER)" ]; then \
		echo "Set AZAD_EVM_URL, HEADER_RELAYER and CELESTIA_RELAYER in $(ENV_FILE)."; exit 1; \
	fi
	forge script script/DeployStage2.s.sol \
		--sig "runForTestnet4Run()" \
		--rpc-url $(TESTNET_RPC_URL) \
		--gas-estimate-multiplier $(GAS_MULTIPLIER) \
		--broadcast \
		--slow \
		--account $(DEPLOYER_ACCOUNT)

# The address the gate to Aztec will have when the deployer's next transaction is the stage 2 deploy:
# the L1 address zBTC is deployed with on Aztec. Sends nothing.
.PHONY: gate-address
gate-address:
	@if [ -z "$(TESTNET_RPC_URL)" ] || [ -z "$(DEPLOYER_ADDRESS)" ] || [ -z "$(CELESTIA_RELAYER)" ]; then \
		echo "Set AZAD_EVM_URL, DEPLOYER_ADDRESS and CELESTIA_RELAYER in ../.env."; exit 1; \
	fi
	forge script script/DeployStage2.s.sol \
		--sig "gateAddress(address)" $(DEPLOYER_ADDRESS) \
		--rpc-url $(TESTNET_RPC_URL)

.PHONY: addresses
addresses:
	@for f in deployments/$(or $(CHAIN),11155111)*.json; do echo "$$f:"; cat "$$f"; echo; done

# Clean
.PHONY: clean
clean:
	forge clean

# Install dependencies
.PHONY: install
install:
	git submodule update --init --recursive
