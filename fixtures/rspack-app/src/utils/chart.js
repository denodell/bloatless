import Chart from 'chart.js/auto';
export function drawChart(canvas, data) {
  return new Chart(canvas, { type: 'bar', data });
}
