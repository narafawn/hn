# Renders Markdown with the official Qiita renderer (increments/qiita-markdown)
# and reports signs of broken formatting as JSON.
require "json"
require "qiita/markdown"

md = File.read(ARGV[0], encoding: "utf-8")
result = Qiita::Markdown::Processor.new(hostname: "qiita.com").call(md)
doc = result[:output]
html = doc.to_s

literal = []
broken_tables = []
doc.xpath(".//text()").each do |node|
  next if node.ancestors.any? { |a| %w[code pre].include?(a.name) }
  text = node.text
  literal << text.strip[0, 80] if text =~ /\*\*|(?<![\w])__\S|^:::|\]\(http/
end
doc.css("p").each do |p|
  t = p.text
  broken_tables << t.strip[0, 80] if t =~ /^\s*\|.*\|\s*$/ || t =~ /\|\s*:?-{3,}/
end

puts JSON.generate(
  strong: doc.css("strong").size,
  literal_markers: literal.uniq,
  broken_tables: broken_tables.uniq,
  html: html
)
