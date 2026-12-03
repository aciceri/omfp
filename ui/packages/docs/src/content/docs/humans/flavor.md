---
title: Flavor (planned)
description: The planned split between omfp's minimal core and a default flavor the starter init.ts imports.
sidebar:
  order: 6
---

:::caution[Planned]
This page describes a design; no flavor package exists in the code yet.
:::

The intended split: the [core](../core/) stays minimal, the kernel, the hosts and the agent tools, while everything
opinionated (the default views and widgets, keys, jobs, agent kinds) moves into a **default flavor**, a package of
cordis plugins. A new workspace's starter `init.ts` imports the flavor, so you can keep it, override parts of it in
your init file, or replace it with your own.
