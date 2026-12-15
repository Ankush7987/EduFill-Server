const mongoose = require('mongoose');

const blogSchema = new mongoose.Schema({
  // Content Fields
  title: { type: String, required: true },
  slug: { type: String, required: true, unique: true, index: true }, 
  content: { type: String, required: true }, 
  excerpt: { type: String, maxLength: 320 }, // Increased to allow flexible UI displays
  
  // Image SEO
  coverImage: { type: String, default: 'https://edufills.com/default-blog.jpg' },
  coverImageAlt: { type: String, default: 'Edufills Blog Post' },
  ogImage: { type: String, default: '' },

  // Categorization
  category: { type: String, default: 'Updates', index: true },
  tags: [{ type: String }],
  seoKeywords: [{ type: String }],

  // Advanced SEO Meta Fields
  metaTitle: { type: String, maxLength: 60 },
  metaDescription: { type: String, maxLength: 160 },
  canonicalUrl: { type: String },
  noIndex: { type: Boolean, default: false },

  // E-E-A-T Author Schema Fields (supports string or { name, url } legacy docs)
  author: { type: mongoose.Schema.Types.Mixed, default: 'Edufills Experts' },
  authorBio: { type: String, default: '' },
  authorUrl: { type: String, default: '' },

  // Structured FAQ for rich snippets
  faqItems: [
    {
      question: { type: String },
      answer: { type: String },
    },
  ],

  // Readability & Publication Signal
  readingTime: { type: Number, default: 5 },
  publishedAt: { type: Date },

  status: { type: String, enum: ['Draft', 'Published'], default: 'Published', index: true },
}, { timestamps: true });

// Compound & text indexes for fast querying and search
blogSchema.index({ status: 1, category: 1, createdAt: -1 });
blogSchema.index({ title: 'text', excerpt: 'text', category: 'text', tags: 'text', seoKeywords: 'text' });

module.exports = mongoose.model('Blog', blogSchema);