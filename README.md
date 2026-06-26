# Homebridge Fluora

Homebridge platform plugin for Fluora smart lights.

<p align="center">
  <img src="demo.webp" alt="Demo of the plugin" width="500">
</p>

This plugin only implements the manual mode Fluora lights running the 3.x.x firmware.

No configuration is needed - literally just install the plugin and add the platform to your Homebridge configuration:

```json
{
  "platform": "Fluora"
}
```

If the Fluora app picks up your lights, your Homebridge instance on the same network should too!

## Development

Install dependencies:

```shell
npm install
```

Build:

```shell
npm run build
```

Lint:

```shell
npm run lint
```

Run a local Homebridge instance:

```shell
npm run watch
```
