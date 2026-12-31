// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity 0.8.34;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IBurnableToken} from "./interfaces/IBurnableToken.sol";

/// @title StubBridgedToken
/// @notice STUB. The public wrapped bitcoin on Ethereum, taBTC, the testnet name of aBTC: the
///         public token beside zBTC on Aztec (SPEC.md section 8, settled). A plain ERC-20 that
///         the portal mints for a deposit: for every deposit in stage 1, and for a public
///         request's in stage 2, where a private request's unit goes to zBTC. It stands in for
///         aBTC's own contract, which adds the conversions to and from zBTC, one for one in whole
///         units, and has no mint backed by nothing (below).
/// @dev It has 8 decimals, like bitcoin, so one smallest unit is one satoshi and a deposit mints
///      exactly as many units as it locked satoshis. Only the portal can mint for a deposit and
///      lock. Any holder can burn its own tokens: the stub portal, or stage 2's desk, burns what
///      paid withdrawals locked, and the reserve burns what proven thefts are owed.
///
///      STUB within the stub: `mintFirstBonds` gives any address a fixed amount once, backed by no
///      bitcoin. It stands in for the ETH bonds of SPEC.md section 8 (settled): the token is
///      otherwise minted only for a deposit, so a new operator would have no way to the token its
///      first bonds are held in. A deployment that sets the amount to zero has no such mint.
///
///      Stage 1's stub portal locks a withdrawal request's tokens with `lock`, which moves them to
///      the portal without an approval first: the portal only ever takes them from the account that
///      asks it to withdraw. Stage 2's contracts take bonds and withdrawals with an allowance.
contract StubBridgedToken is ERC20, IBurnableToken {
    // -------------------- Errors --------------------
    error StubBridgedToken__NotPortal(address caller);
    error StubBridgedToken__NoFirstBonds();
    error StubBridgedToken__FirstBondsTaken(address account);

    // -------------------- Events --------------------
    /// @notice STUB. `account` took its first bonds from the stand-in mint.
    event FirstBondsMinted(address indexed account, uint256 amount);

    // -------------------- Immutables --------------------
    /// @notice The only address allowed to mint for a deposit.
    address public immutable PORTAL;
    /// @notice STUB. What `mintFirstBonds` gives an address, in the token's units. Zero for a
    ///         deployment without that mint.
    uint256 public immutable FIRST_BONDS;

    // -------------------- State --------------------
    /// @notice STUB. Whether an address has taken its first bonds.
    mapping(address account => bool) public firstBondsTaken;

    // -------------------- Constructor --------------------
    /// @param portal The contract allowed to mint for a deposit
    /// @param firstBonds STUB. What `mintFirstBonds` gives an address, or zero for no such mint
    constructor(address portal, uint256 firstBonds) ERC20("Azad test bitcoin", "taBTC") {
        PORTAL = portal;
        FIRST_BONDS = firstBonds;
    }

    // -------------------- Functions --------------------

    /// @notice Mints `amount` satoshis' worth of the token to `to`.
    function mint(address to, uint256 amount) external {
        _onlyPortal();
        _mint(to, amount);
    }

    /// @notice STUB. Mints the caller `FIRST_BONDS` of the token, once for each address, for an
    ///         operator's circuit bond and first epoch bond.
    /// @dev What it mints is backed by no bitcoin, and nothing ties it to the bonds: the caller
    ///      holds it as it holds any of the token.
    function mintFirstBonds() external {
        if (FIRST_BONDS == 0) revert StubBridgedToken__NoFirstBonds();
        if (firstBondsTaken[msg.sender]) revert StubBridgedToken__FirstBondsTaken(msg.sender);
        firstBondsTaken[msg.sender] = true;
        _mint(msg.sender, FIRST_BONDS);
        emit FirstBondsMinted(msg.sender, FIRST_BONDS);
    }

    /// @notice Moves `amount` from `from` to the portal, where it stays locked.
    function lock(address from, uint256 amount) external {
        _onlyPortal();
        _transfer(from, PORTAL, amount);
    }

    /// @inheritdoc IBurnableToken
    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }

    /// @notice The number of decimals: 8, the same as bitcoin.
    function decimals() public pure override returns (uint8) {
        return 8;
    }

    // -------------------- Internal --------------------

    function _onlyPortal() internal view {
        if (msg.sender != PORTAL) revert StubBridgedToken__NotPortal(msg.sender);
    }
}
