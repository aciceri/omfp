# ENV-084, ENV-086, ENV-087. One std-only program for the package builder and the activation step.
{ writers }:
writers.writeRust "omfp-mac-app" { rustcArgs = [ "--edition=2021" ]; } (
  builtins.readFile ./mac-app.rs
)
