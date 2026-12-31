// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "OmfpAddress",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "OmfpAddress", targets: ["OmfpAddress"])],
    targets: [
        .target(name: "OmfpAddress"),
        .testTarget(name: "OmfpAddressTests", dependencies: ["OmfpAddress"]),
    ]
)
