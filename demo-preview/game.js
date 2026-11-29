const board = document.getElementById('board');
const ctx = board.getContext('2d');
const score = document.getElementById('score');
const message = document.getElementById('message');
const dropButton = document.getElementById('drop');
const height = 19;
const speed = Number(document.body.dataset.speed);
let layers, moving, direction, ended, lastFrame;

function reset() {
  layers = [{ x: 143, width: 114 }];
  moving = { x: 0, width: layers[0].width };
  direction = 1;
  ended = false;
  score.value = 0;
  dropButton.disabled = false;
  message.textContent = 'Line up the moving slice with the stack.';
}

function drop() {
  if (ended) return;
  const top = layers.at(-1);
  const left = Math.max(top.x, moving.x);
  const right = Math.min(top.x + top.width, moving.x + moving.width);
  if (right - left < 4) {
    ended = true;
    dropButton.disabled = true;
    message.textContent = 'Missed! Restart to try again.';
    return;
  }
  layers.push({ x: left, width: right - left });
  score.value = layers.length - 1;
  moving = { x: direction > 0 ? 0 : board.width - (right - left), width: right - left };
  message.textContent = 'Keep stacking.';
}

function draw(time) {
  const elapsed = Math.min(time - (lastFrame ?? time), 40);
  lastFrame = time;
  if (!ended) {
    moving.x += direction * speed * elapsed;
    if (moving.x < 0 || moving.x + moving.width > board.width) {
      moving.x = Math.max(0, Math.min(moving.x, board.width - moving.width));
      direction *= -1;
    }
  }
  ctx.clearRect(0, 0, board.width, board.height);
  const visible = layers.slice(-11);
  for (const [index, layer] of [...visible, moving].entries()) {
    if (ended && layer === moving) continue;
    const y = board.height - (index + 1) * (height + 2) - 12;
    ctx.fillStyle = layer === moving ? '#77f4fb' : '#4f90d7';
    ctx.shadowBlur = layer === moving ? 12 : 0;
    ctx.shadowColor = '#6debf9';
    ctx.beginPath();
    ctx.roundRect(layer.x, y, layer.width, height, Math.min(6, layer.width / 2));
    ctx.fill();
  }
  requestAnimationFrame(draw);
}

dropButton.addEventListener('click', drop);
document.getElementById('reset').addEventListener('click', reset);
board.addEventListener('pointerdown', drop);
document.addEventListener('keydown', event => {
  if (event.code !== 'Space' || event.target instanceof HTMLButtonElement) return;
  event.preventDefault();
  if (!event.repeat) drop();
});
reset();
requestAnimationFrame(draw);
