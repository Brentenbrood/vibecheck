(function () {
  try {
    var theme = localStorage.getItem('vibecheck:theme');
    document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
    var width = localStorage.getItem('vibecheck:sidebar-width');
    if (width) document.documentElement.style.setProperty('--sidebar-width', width);
    if (localStorage.getItem('vibecheck:sidebar-collapsed') === '1') {
      document.documentElement.dataset.sidebarCollapsed = '1';
    }
  } catch (error) {}
})();
