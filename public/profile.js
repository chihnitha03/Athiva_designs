const API_BASE = window.location.protocol === 'file:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
  ? 'http://localhost:4000/api'
  : `${window.location.origin}/api`;
const profileUsername = document.getElementById('profile-username');
const profileEmail = document.getElementById('profile-email');
const profileCreated = document.getElementById('profile-created');
const profileOrderCount = document.getElementById('profile-order-count');
const wishlistItems = document.getElementById('wishlist-items');
const orderHistory = document.getElementById('order-history');
const profileStatus = document.getElementById('profile-status');
const logoutBtn = document.getElementById('logout-btn');
const emailPrompt = document.getElementById('email-prompt');
const emailForm = document.getElementById('email-form');
const emailInput = document.getElementById('profile-email-input');
const emailFormMessage = document.getElementById('email-form-message');

function getToken(){
  return localStorage.getItem('token');
}

function redirectToAuth(){
  window.location.href = 'auth.html';
}

function showProfileUnavailable(message){
  profileStatus.textContent = message;
  profileUsername.textContent = '-';
  profileEmail.textContent = 'Not available';
  profileCreated.textContent = '-';
  profileOrderCount.textContent = '0';
  emailPrompt.classList.add('hidden');
  logoutBtn.classList.add('hidden');
  wishlistItems.innerHTML = '<p>Log in to view your wishlist.</p>';
  orderHistory.innerHTML = '<p>Log in to view your order history.</p>';
}

function renderWishlist(items){
  if(!items.length){
    wishlistItems.innerHTML = '<p>No wishlist items yet. Add some from the store.</p>';
    return;
  }
  wishlistItems.innerHTML = items.map(item => `
    <div class="wishlist-card">
      <img src="${item.image}" alt="${item.name}">
      <div>
        <strong>${item.name}</strong>
        <div>₹${item.price}</div>
        <div class="small-text">${item.category || 'Saree'}</div>
      </div>
    </div>
  `).join('');
}

function renderOrders(orders){
  if(!orders.length){
    orderHistory.innerHTML = '<p>No orders placed yet.</p>';
    return;
  }
  orderHistory.innerHTML = orders.map(order => `
    <div class="order-card">
      <div class="order-header">
        <strong>Order #${order.user_order_number || order.id}</strong>
        <span>₹${order.total}</span>
      </div>
      <div class="small-text">Placed on ${new Date(order.created_at).toLocaleDateString()}</div>
      <div class="order-items">
        ${order.items.map(item => `
          <a class="ordered-item" href="index.html?product=${item.product_id}" title="Open product details">
            ${item.image ? `<img src="${item.image}" alt="${item.name || 'Ordered saree'}">` : ''}
            <span><strong>${item.name || `Product #${item.product_id}`}</strong><br>${item.category || 'Saree'} · ${item.qty} × ₹${item.price}<br><small>Open saree details →</small></span>
          </a>
        `).join('')}
      </div>
    </div>
  `).join('');
}

async function loadProfile(){
  const token = getToken();
  if(!token) return redirectToAuth();
  try{
    const res = await fetch(`${API_BASE}/profile`, { headers:{ 'Authorization': 'Bearer '+token } });
    const data = await res.json();
    if(!res.ok){
      if(res.status === 401){
        localStorage.removeItem('token');
        return redirectToAuth();
      }
      showProfileUnavailable(data.error || 'Unable to load profile. Please log in again.');
      return;
    }
    profileUsername.textContent = data.user.username;
    profileEmail.textContent = data.user.email || 'Not added yet';
    profileCreated.textContent = new Date(data.user.created_at).toLocaleDateString();
    profileOrderCount.textContent = data.orderCount ?? (data.orders || []).length;
    emailPrompt.classList.toggle('hidden', Boolean(data.user.email));
    logoutBtn.classList.remove('hidden');
    renderWishlist(data.wishlist || []);
    renderOrders(data.orders || []);
    profileStatus.textContent = 'Welcome back!';
  }catch(err){
    showProfileUnavailable('Unable to connect to the server. Please log in again.');
  }
}

logoutBtn.addEventListener('click', ()=>{
  localStorage.removeItem('token');
  window.location.href = 'auth.html';
});

loadProfile();

emailForm.addEventListener('submit', async event => {
  event.preventDefault();
  emailFormMessage.textContent = 'Saving email...';
  try {
    const res = await fetch(`${API_BASE}/profile/email`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + getToken() },
      body: JSON.stringify({ email: emailInput.value.trim() })
    });
    const data = await res.json();
    if (!res.ok) {
      emailFormMessage.textContent = data.error || 'Unable to save email.';
      return;
    }
    emailFormMessage.textContent = 'Email saved successfully.';
    loadProfile();
  } catch (err) {
    emailFormMessage.textContent = 'Network error while saving email.';
  }
});
