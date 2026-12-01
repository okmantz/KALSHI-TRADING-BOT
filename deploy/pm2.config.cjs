// pm2 (any machine with Node):  npm i -g pm2 && pm2 start deploy/pm2.config.cjs && pm2 save && pm2 startup
module.exports = { apps: [{ name: 'kalshi-bot', script: 'cli/run.mjs', autorestart: true, max_restarts: 50, restart_delay: 10000 }] };
