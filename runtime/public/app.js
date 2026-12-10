const fields = {
  'ADD.txt': document.querySelector('#addresses'),
  'config.json': document.querySelector('#config'),
};
const status = document.querySelector('#status');
async function call(key, options) {
  const r = await fetch('/admin/' + key, options);
  if (!r.ok) throw new Error(r.status === 403 ? '请重新登录' : await r.text());
  return r;
}
async function load(button) {
  const key = button.dataset.key;
  const r = await call(key);
  fields[key].value =
    key === 'config.json'
      ? JSON.stringify(await r.json(), null, 2)
      : await r.text();
  button.disabled = false;
  button.onclick = async () => {
    button.disabled = true;
    try {
      await call(key, { method: 'POST', body: fields[key].value });
      status.textContent = '已保存 ' + key;
    } catch (e) {
      status.textContent = e.message;
    } finally {
      button.disabled = false;
    }
  };
}
for (const button of document.querySelectorAll('button[data-key]'))
  load(button).catch((e) => (status.textContent = e.message));
call('subscription')
  .then((r) => r.json())
  .then((data) => (document.querySelector('#sub').value = data.url))
  .catch((e) => (status.textContent = e.message));
